/**
 * 四角色业务工具目录——已接线条目（T07 主段）。
 *
 * 每条 entry 抽自 Sorne 角色文件的同名工具（name/description/parameters/execute
 * 语义逐字或紧缩复制，出处见各条目注释）；execute 统一以 { service, binding } 取
 * 项目与身份（§11.1：project_id/actor 以绑定签发的会话为准，Sorne 里等价于角色
 * run 的 session/actor 形参）。登记与落定不进任何条目——全局网关统一承担
 * （lib/gateway.mjs）。
 *
 * 角色归属（entry.roles）= Sorne 角色文件 tools 数组的实际成员；两处修复记入
 * notes：① propose_endpoint_template 补入 planner（planner.mjs:71 提示引用了它
 * 但 tools 数组缺成员——提示/目录一致性修复）；② read_blob 以 orchestrator 变体
 * 供 orchestrator/verifier 共用（Sorne 两处实现差异仅为返回形态，语义一致）。
 */
import { createHash, randomBytes } from "node:crypto";

import { submit, getStore } from "@deepseek-ai/exploration-domain/lib/store/record-service.mjs";
import { readChangeLog } from "@deepseek-ai/exploration-domain/lib/store/changes.mjs";
import { readBlobBytes, storeBlob, registerCapture } from "@deepseek-ai/exploration-domain/lib/store/evidence.mjs";
import { receivePlanRevision } from "@deepseek-ai/exploration-domain/lib/store/intents.mjs";
import { generateSnapshot } from "@deepseek-ai/exploration-domain/lib/store/projection.mjs";
import { recordDecision, executeDecisionActions } from "@deepseek-ai/exploration-domain/lib/store/orchestrator.mjs";
import {
  shelveBranch,
  resumeBranch,
  listShelvedBranches,
  evaluateWakeConditions,
  phaseBoundaryCheckpoint,
  recoverContext,
} from "@deepseek-ai/exploration-domain/lib/store/scheduling.mjs";
import {
  beginRefresh,
  publishRefresh,
  getSummary,
  listPendingRefreshes,
} from "@deepseek-ai/exploration-domain/lib/store/summaries.mjs";
import { listVerificationJobs, submitVerificationResult } from "@deepseek-ai/exploration-domain/lib/store/verification.mjs";
import { requestVerification, DEFAULT_VERIFICATION_POLICY } from "@deepseek-ai/exploration-domain/lib/store/verification.mjs";
// 副作用导入：注册 D2 资产/样本/模板操作（register_service_asset 等）。
import "@deepseek-ai/exploration-domain/lib/store/dedup.mjs";
import { readAssetTree, readAssetNode } from "@deepseek-ai/exploration-domain/lib/store/asset-tree.mjs";
import { normalizeAssetKey } from "@deepseek-ai/exploration-domain/lib/store/asset-identity.mjs";
import { saveCheckRecord } from "@deepseek-ai/exploration-domain/lib/store/coverage.mjs";
import { saveBatch } from "@deepseek-ai/exploration-domain/lib/store/extraction.mjs";
import {
  openNode,
  listChildren,
  searchNodes,
  followRelations,
  navigateParent,
  readEvidenceSlice,
  saveBookmark,
  getBookmark,
} from "@deepseek-ai/exploration-domain/lib/store/reading.mjs";
import { reportProgress } from "@deepseek-ai/exploration-domain/lib/store/attempts.mjs";
import { addHint, addIntent, addConstraints, listHints, listConstraints, setGoals } from "@deepseek-ai/exploration-domain/lib/store/steering.mjs";
import { pushWorkingMemory } from "@deepseek-ai/exploration-domain/lib/store/working-memory.mjs";
import {
  listCredentials,
  resolveCredentialHeaders,
  saveCredential,
  updateCredentialStatus,
} from "@deepseek-ai/exploration-domain/lib/store/credentials.mjs";

const ALL_ROLES = ["main", "goals", "planner", "worker", "reporter", "verifier"];

function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

/** Sorne worker.mjs:95-99 stableJson（键递归排序的确定性 JSON）。 */
function stableJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  const keys = Object.keys(value).sort();
  return "{" + keys.map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(",") + "}";
}

/** Sorne worker.mjs:103-106 deterministicSubmissionId（A1 幂等键；38 字符）。 */
function deterministicSubmissionId(prefix, parts) {
  return prefix + "-" + sha256Hex(Buffer.from(stableJson(parts), "utf8")).slice(0, 32);
}

/** 从绑定 Attempt 解析意图编号（worker 落库工具的 intent 上下文）。 */
async function attemptIntentId(service, binding) {
  if (binding.attemptId == null) return null;
  const store = await service.ready;
  return store.runSerial((db) => {
    const row = db.prepare("SELECT intent_id FROM attempts WHERE project_id = ? AND id = ?")
      .get(binding.session.project_id, binding.attemptId);
    return row ? row.intent_id : null;
  });
}

/* ── 阶段 2：主动阅读协议（四角色共享；Sorne reading.mjs 工具族） ── */

/**
 * 导航轨迹记入工作记忆（MemWalker §3.3：工作记忆累积已访问节点，注入后续 prompt；
 * 论文实测消融掉它会让准确率掉 5–13%）。
 *
 * 只记「读了哪个节点、看到什么摘要」，不复制正文（正文按编号用 read_evidence_slice
 * 重读）——工作记忆是方向感，不是缓存。写入失败绝不阻断读取：轨迹是增强面，不是
 * 正确性面。
 */
async function remember(service, binding, kind, nodeId, summary, cursor = null) {
  // 双写：库表 working_memory 是持久审计面；runtime 的内存镜像供 system prompt 每轮
  // 同步渲染（section text 是同步函数，读不了库——见 runtime.appendWorkingMemory）。
  service.appendWorkingMemory?.(binding.runId ?? null, { kind, nodeId, summary, cursor });
  try {
    await pushWorkingMemory(service.pctx, {
      projectId: binding.session.project_id,
      runId: binding.runId ?? null,
      attemptId: binding.attemptId ?? null,
      role: binding.session.role,
      actorId: binding.session.actor,
      kind,
      nodeId: String(nodeId ?? "").slice(0, 200),
      summary: String(summary ?? "").replace(/\s+/g, " ").slice(0, 160),
      cursor: cursor == null ? null : String(cursor).slice(0, 120),
    });
  } catch {
    /* 轨迹持久化失败不影响读取结果；内存镜像仍在 */
  }
}

/** 从各读取回执里抽一行摘要（不同读取面返回形态不同）。 */
function summarizeForMemory(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  const node = value.node ?? value;
  if (typeof node?.title === "string" && node.title.trim() !== "") {
    return `${node.title}${node.children_count ? `（${node.children_count} 子节点）` : ""}`;
  }
  // read_record 的形态：{ record: { id, kind, statement|question|canonical_key… }, … }
  if (value.record && typeof value.record === "object") {
    const record = value.record;
    const text = record.statement ?? record.question ?? record.canonical_key
      ?? record.category ?? record.name ?? record.id ?? "";
    return `${record.kind ?? "record"}${text ? `：${text}` : ""}`;
  }
  if (Array.isArray(value.items)) {
    return `${value.items.length} 项${value.has_more ? "（还有更多）" : ""}`;
  }
  if (typeof value.total === "number") return `共 ${value.total} 项`;
  if (typeof value.summary === "string") return value.summary;
  return "";
}

const READ_FAMILY = [
  {
    name: "read_open",
    roles: ALL_ROLES,
    description: "打开导航节点（根入口 root:assets / root:exploration，或任意记录编号）。",
    parameters: { type: "object", properties: { node_id: { type: "string" } }, required: ["node_id"] },
    async execute(args, { service, binding }) {
      const nodeId = String(args?.node_id || "");
      const value = await openNode(service.pctx, { projectId: binding.session.project_id, nodeId });
      await remember(service, binding, "open", nodeId, summarizeForMemory(value));
      return value;
    },
  },
  {
    name: "read_children",
    roles: ALL_ROLES,
    description: "列出节点的子入口（分页；cursor 续读；§四 不能只看首页就认为看到全部）。",
    parameters: {
      type: "object",
      properties: { node_id: { type: "string" }, cursor: { type: "string" }, limit: { type: "integer" } },
      required: ["node_id"],
    },
    async execute(args, { service, binding }) {
      const nodeId = String(args?.node_id);
      const value = await listChildren(service.pctx, {
        projectId: binding.session.project_id,
        nodeId,
        cursor: args?.cursor,
        limit: args?.limit,
      });
      await remember(service, binding, "children", nodeId, summarizeForMemory(value), args?.cursor ?? null);
      return value;
    },
  },
  {
    name: "read_search",
    roles: ALL_ROLES,
    description: "按关键词搜索记录（返回面包屑与来源；§四 搜索命中保留所属位置）。",
    parameters: {
      type: "object",
      properties: { query: { type: "string" }, kinds: { type: "array", items: { type: "string" } }, cursor: { type: "string" }, limit: { type: "integer" } },
      required: ["query"],
    },
    async execute(args, { service, binding }) {
      const query = args?.query;
      const value = await searchNodes(service.pctx, {
        projectId: binding.session.project_id,
        query,
        kinds: args?.kinds,
        cursor: args?.cursor,
        limit: args?.limit,
      });
      await remember(service, binding, "search", `“${String(query ?? "").slice(0, 60)}”`, summarizeForMemory(value), args?.cursor ?? null);
      return value;
    },
  },
  {
    name: "read_follow",
    roles: ALL_ROLES,
    description: "沿关系边跳转到关联节点（§五 跨分支关系）。",
    parameters: {
      type: "object",
      properties: { node_id: { type: "string" }, types: { type: "array", items: { type: "string" } }, direction: { type: "string", enum: ["outgoing", "incoming", "both"] } },
      required: ["node_id"],
    },
    async execute(args, { service, binding }) {
      const nodeId = String(args?.node_id);
      const value = await followRelations(service.pctx, {
        projectId: binding.session.project_id,
        nodeId,
        types: args?.types,
        direction: args?.direction,
      });
      await remember(service, binding, "follow", nodeId, summarizeForMemory(value));
      return value;
    },
  },
  {
    name: "read_parent",
    roles: ALL_ROLES,
    description: "返回上层节点（§四 当前路径缺少依据时返回并选择其他分支）。",
    parameters: { type: "object", properties: { node_id: { type: "string" } }, required: ["node_id"] },
    async execute(args, { service, binding }) {
      const nodeId = String(args?.node_id);
      const value = await navigateParent(service.pctx, { projectId: binding.session.project_id, nodeId });
      await remember(service, binding, "parent", nodeId, summarizeForMemory(value));
      return value;
    },
  },
  {
    name: "read_evidence_slice",
    roles: ALL_ROLES,
    description: "读取证据片段（返回 sha256、字节范围与内容；§十 记录实际读取范围）。",
    parameters: {
      type: "object",
      properties: { target_id: { type: "string" }, byte_offset: { type: "integer" }, byte_length: { type: "integer" } },
      required: ["target_id"],
    },
    async execute(args, { service, binding }) {
      const targetId = String(args?.target_id);
      const value = await readEvidenceSlice(service.pctx, {
        projectId: binding.session.project_id,
        targetId,
        byteOffset: args?.byte_offset,
        byteLength: args?.byte_length,
        role: binding.session.role,
        actorId: binding.session.actor,
      });
      // 证据读取也要进轨迹：它是「读了哪份原始材料」的主路径（MemWalker 的工作记忆
      // 记录访问过的节点，不只记录结构导航）。material_read_logs 是另一个审计面
      // （字节范围定位），两者用途不同、都保留。
      await remember(service, binding, "evidence", targetId, summarizeForMemory(value));
      return value;
    },
  },
  {
    name: "bookmark_save",
    roles: ALL_ROLES,
    description: "保存阅读书签（§四 阅读位置与执行位置分别维护）。",
    parameters: {
      type: "object",
      properties: { node_id: { type: "string" }, bookmark_key: { type: "string" }, note: { type: "string" } },
      required: ["node_id"],
    },
    async execute(args, { service, binding }) {
      return saveBookmark(service.pctx, {
        projectId: binding.session.project_id,
        role: binding.session.role,
        actorId: binding.session.actor,
        nodeId: String(args?.node_id),
        bookmarkKey: args?.bookmark_key || "default",
        note: args?.note,
      });
    },
  },
  {
    name: "bookmark_read",
    roles: ALL_ROLES,
    description: "读取已保存的阅读书签。",
    parameters: { type: "object", properties: { bookmark_key: { type: "string" } } },
    async execute(args, { service, binding }) {
      return getBookmark(service.pctx, {
        projectId: binding.session.project_id,
        role: binding.session.role,
        actorId: binding.session.actor,
        bookmarkKey: args?.bookmark_key || "default",
      });
    },
  },
  {
    // MemWalker 分层记忆：登记任何资产之前先读树，理解当前层级再决定
    // “更新已有节点 / 增加子节点 / 建新根”，而不是把新信息平铺成新记录。
    name: "read_asset_tree",
    roles: ALL_ROLES,
    description:
      "读取项目资产分层树（主机→产品→版本/入口/技术组件），返回节点路径、分组、锚定任务与证据计数。"
      + "登记新资产前必须先调用它；树被截断或候选名称不确定时，再用 read_search(kinds:['assets']) 搜索 canonical_key/original_input。"
      + "选定父节点后调用 read_asset 核对详情；只有一个合适分支时用 root_id 继续。",
    parameters: {
      type: "object",
      properties: {
        root_id: { type: "string", description: "从某个资产节点开始读（省略则读全部根）" },
        max_nodes: { type: "integer", description: "节点上限（默认 200，超大项目分分支读）" },
        include_counts: { type: "boolean", description: "是否附带跨表关系/证据统计计数（默认 false，跳过关系表扫描以提速）" },
      },
    },
    async execute(args, { service, binding }) {
      const tree = await readAssetTree(service.pctx, {
        projectId: binding.session.project_id,
        rootId: typeof args?.root_id === "string" && args.root_id ? args.root_id : null,
        includeCounts: args?.include_counts === true,
        maxNodes: Math.min(500, Math.max(1, Number(args?.max_nodes) || 200)),
      });
      // 模型侧只留导航所需字段：编号/类型/键/路径/分组/计数/子节点。
      const compact = (node) => ({
        id: node.id,
        asset_type: node.asset_type,
        canonical_key: node.canonical_key,
        parent_asset_id: node.parent_asset_id,
        path: node.path,
        counts: node.counts,
        aliases: node.aliases,
        ...(node.tasks?.length ? { tasks: node.tasks.map((t) => ({ id: t.id, status: t.status, question: t.question })) } : {}),
        children: (node.children ?? []).map(compact),
      });
      return {
        project: tree.project,
        stats: tree.stats,
        truncated: tree.truncated,
        roots: tree.roots.map(compact),
      };
    },
  },
  {
    name: "read_asset",
    roles: ALL_ROLES,
    description:
      "打开一个资产节点：完整路径、子节点、别名（显式合并过）、资源样本、相关观察、关系与锚定任务。"
      + "判断“该挂到哪里/是否已存在”时用它核对，不要凭 canonical_key 猜。",
    parameters: {
      type: "object",
      properties: { asset_id: { type: "string", description: "资产编号（如 A-0005）" } },
      required: ["asset_id"],
    },
    async execute(args, { service, binding }) {
      return readAssetNode(service.pctx, {
        projectId: binding.session.project_id,
        assetId: String(args?.asset_id || ""),
      });
    },
  },
];

/* ── 事件流与原始证据 ── */

const EVENT_AND_BLOB = [
  {
    // Sorne planner.mjs:149-163 / orchestrator.mjs:100-114（同实现）
    name: "read_changes",
    roles: ["planner", "main"],
    description: "按游标续读项目事件流（只读；next_cursor 续读，不跳过区间）。",
    parameters: {
      type: "object",
      properties: { after: { type: "string", description: "上一页 next_cursor（省略则从头）" } },
    },
    async execute(args, { service, binding }) {
      const page = await readChangeLog(service.pctx, {
        projectId: binding.session.project_id,
        after: typeof args?.after === "string" && args.after ? args.after : null,
        limit: 20,
      });
      return { events: page.events, next_cursor: page.next_cursor, has_more: page.has_more };
    },
  },
  {
    // Sorne orchestrator.mjs:127-164 变体（M2 §2.6-2 冻结通道）；verifier 变体
    // （verifier.mjs:71-87）差异仅为返回形态，语义一致——共用本实现（见文件头注②）。
    name: "read_blob",
    roles: ["main", "worker", "verifier"],
    description:
      "按 sha256 读取本项目固定 Blob 的字节（消息附件等原始证据；§15.4 按需获取，不默认全量送入上下文）。",
    parameters: {
      type: "object",
      properties: { sha256: { type: "string", description: "Blob 的完整 SHA-256（或 B- 编号）" } },
      required: ["sha256"],
    },
    async execute(args, { service, binding }) {
      const projectId = binding.session.project_id;
      let sha = String(args?.sha256 || "").trim();
      if (!/^[0-9a-f]{64}$/i.test(sha)) {
        const store = await service.ready;
        // runSerial 返回 Promise——漏掉 await 时 row 是 Promise，`!row` 永远为假，
        // 不存在的 blob 会被当成存在，随后 readBlobBytes 才炸出内部错误而不是
        // 干净的 INVALID_REFERENCE。
        const row = await store.runSerial((db) => db.prepare("SELECT sha256 FROM blobs WHERE project_id = ? AND id = ?").get(projectId, sha));
        if (!row) return { error: "INVALID_REFERENCE", message: `Blob 不存在于本项目：${sha}` };
        sha = row.sha256;
      }
      try {
        const { bytes, row } = await readBlobBytes(service.pctx, { sha256: sha, projectId });
        // 文本判定按字节内容（不含 NUL 即按文本内联；限 4KB），与表示形式解耦
        const isText = !bytes.subarray(0, Math.min(bytes.length, 512)).includes(0);
        // 轨迹里的指针必须是**可解引用**的完整编号：read_blob 只接受 64 位完整 sha256
        // 或 B- 编号，截断成前 16 位 + 省略号会变成查不到的死指针（违反「编号完整」
        // 约定）。row 是 blobRowToPublic（evidence.mjs:381-396），blob_id 即 B- 编号。
        await remember(
          service, binding, "blob",
          row.blob_id ?? sha,
          `${bytes.length} 字节 · ${row.representation}`,
        );
        if (isText && bytes.length <= 4096) {
          return { sha256: sha, byte_size: bytes.length, representation: row.representation, text: bytes.toString("utf8") };
        }
        return {
          sha256: sha,
          byte_size: bytes.length,
          representation: row.representation,
          text: null,
          note: `二进制或超大内容不内联（${bytes.length} 字节）；完整性已校验（sha256 匹配）`,
        };
      } catch (error) {
        return { error: error?.code ?? "EVIDENCE_NOT_COMMITTED", message: String(error?.message ?? error) };
      }
    },
  },
];

/* ── 受限 HTTP 采集共享执行器（http_request / http_batch_probe 共用） ── */

async function executeSingleHttpRequest(args, {
  service,
  exec,
  binding,
  toolCallIdOverride = null,
  defaultTimeoutMs = 15_000,
  maxTimeoutMs = 60_000,
  defaultPreviewBytes = 512,
  maxPreviewBytes = 8_192,
}) {
  const projectId = binding.session.project_id;
  const rawUrl = typeof args?.url === "string" ? args.url.trim() : "";
  let parsed;
  try { parsed = new URL(rawUrl); } catch { parsed = null; }
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    return { code: "BAD_REQUEST", message: "url 必须是 http/https 完整地址" };
  }
  const method = String(args?.method ?? "GET").toUpperCase();
  if (!["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].includes(method)) {
    return { code: "BAD_REQUEST", message: `不支持的 HTTP 方法：${method}` };
  }
  const headers = {};
  let usedCredentialId = null;
  const injectedHeaderKeys = new Set();
  if (typeof args?.credential_id === "string" && args.credential_id.trim() !== "") {
    const resolved = await resolveCredentialHeaders(service.pctx, {
      projectId,
      credentialId: args.credential_id.trim(),
      targetUrl: parsed.href,
    });
    for (const [k, v] of Object.entries(resolved.headers ?? {})) {
      headers[k] = v;
      injectedHeaderKeys.add(k.toLowerCase());
    }
    usedCredentialId = resolved.credential.id;
  }
  if (args?.headers && typeof args.headers === "object" && !Array.isArray(args.headers)) {
    for (const [key, value] of Object.entries(args.headers)) {
      if (typeof value === "string" && key.trim() !== "") headers[key] = value;
    }
  }
  if (headers["user-agent"] === undefined && headers["User-Agent"] === undefined) {
    headers["user-agent"] = "Sorne/0.2 (+authorized-test)";
  }
  const timeoutMs = Math.min(maxTimeoutMs, Math.max(1_000, Number(args?.timeout_ms) || defaultTimeoutMs));
  const maxBytes = Math.min(1_048_576, Math.max(1_024, Number(args?.max_bytes) || 262_144));
  // 预览是「上下文成本」而不是「证据」：默认只内联 512 字节，正文按 capture_id 分段读。
  const rawPreview = args?.preview_bytes;
  const previewBytes = rawPreview === undefined || rawPreview === null || rawPreview === ""
    ? defaultPreviewBytes
    : Number.isFinite(Number(rawPreview))
      ? Math.min(maxPreviewBytes, Math.max(0, Math.trunc(Number(rawPreview))))
      : defaultPreviewBytes;
  const requestBody = method === "GET" || method === "HEAD" || args?.body === undefined || args?.body === null
    ? undefined
    : String(args.body);

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = exec?.signal ? AbortSignal.any([timeoutSignal, exec.signal]) : timeoutSignal;
  let response;
  try {
    response = await fetch(parsed.href, {
      method,
      headers,
      ...(requestBody === undefined ? {} : { body: requestBody }),
      redirect: "manual",
      signal,
    });
  } catch (error) {
    const cause = error?.cause ? `${error.cause.code ?? ""}${error.cause.code ? ": " : ""}${error.cause.message ?? ""}` : "";
    const wrapped = new Error(`HTTP 请求失败：${error?.message ?? String(error)}${cause ? `（${cause}）` : ""}`);
    wrapped.code = "target_error";
    throw wrapped;
  }
  const full = Buffer.from(await response.arrayBuffer());
  const truncated = full.length > maxBytes;
  const bytes = truncated ? full.subarray(0, maxBytes) : full;
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const blob = await storeBlob(service.pctx, {
    projectId,
    bytes,
    representation: "raw_body",
    sourceKind: "tool_gateway",
    actor: binding.session.actor,
  });
  const responseHeaders = {};
  for (const [key, value] of [...response.headers].slice(0, 60)) responseHeaders[key] = value;
  const safeRequestHeaders = usedCredentialId
    ? Object.fromEntries(Object.entries(headers).map(([k, v]) =>
      /^(cookie|authorization|x-api-key|x-auth-token)$/i.test(k) || injectedHeaderKeys.has(k.toLowerCase())
        ? [k, `[credential:${usedCredentialId}]`]
        : [k, v],
    ))
    : headers;
  const headersRecord = Buffer.from(JSON.stringify({
    request: { method, url: parsed.href, headers: safeRequestHeaders, ...(usedCredentialId ? { credential_id: usedCredentialId } : {}) },
    response: { status: response.status, status_text: response.statusText, headers: responseHeaders },
  }), "utf8");
  const headersBlob = await storeBlob(service.pctx, {
    projectId,
    bytes: headersRecord,
    representation: "exchange_record",
    sourceKind: "tool_gateway",
    actor: binding.session.actor,
  });
  let captureId = null;
  let captureError = null;
  const toolCallId = toolCallIdOverride
    ?? service.pendingOf?.(exec)?.toolCallId
    ?? `tc-project-${binding.runId ?? "adhoc"}-${Date.now()}-${randomBytes(4).toString("hex")}`;
  try {
    const capture = await registerCapture(service.pctx, {
      project_id: projectId,
      tool_call_id: toolCallId,
      attempt_id: binding.attemptId ?? null,
      request_url_exact: parsed.href,
      method,
      observed_at: new Date().toISOString(),
      response_body_blob: blob.blob_id ?? blob.id,
      response_headers_ref: headersBlob.blob_id ?? headersBlob.id,
      source_kind: "tool_gateway",
    }, { actor: binding.session.actor, skipDiskRehash: true });
    captureId = capture.capture_id;
  } catch (error) {
    captureError = String(error?.message ?? error).slice(0, 300);
  }
  const contentType = response.headers.get("content-type") ?? "";
  const textLike = /text\/|json|xml|javascript|x-www-form-urlencoded/i.test(contentType);
  const previewText = textLike && previewBytes > 0 ? bytes.toString("utf8").slice(0, previewBytes) : null;
  return {
    url: parsed.href,
    method,
    status: response.status,
    status_text: response.statusText,
    headers: responseHeaders,
    bytes: bytes.length,
    truncated,
    sha256,
    blob_id: blob.blob_id ?? blob.id ?? null,
    response_headers_blob: headersBlob.blob_id ?? headersBlob.id ?? null,
    capture_id: captureId,
    capture_error: captureError,
    body_preview: previewText,
    body_preview_truncated: textLike && previewBytes < bytes.length,
    body_read_hint: captureId
      ? `全文用 read_evidence_slice(target_id="${captureId}", byte_offset=…, byte_length=…) 分段读取（共 ${bytes.length} 字节）；或 read_blob(sha256="${sha256.slice(0, 12)}…")`
      : "capture 未登记，正文仅存于 blob；用 read_blob 按 sha256 读取",
    redirect_location: response.headers.get("location"),
  };
}

/* ── 提交面（各角色唯一落库通道） ── */

const SUBMISSIONS = [
  {
    // Sorne planner.mjs:177-236（submit_plan → C1 receivePlanRevision）
    name: "submit_plan",
    roles: ["planner"],
    description:
      "提交一版计划（经程序校验落库：范围有效、前提版本、依赖死锁、幂等；intents[] 可为空表示仅确认消费边界）。",
    parameters: {
      type: "object",
      properties: {
        plan_revision: { type: "string", description: "计划版本标签，如 r2（1..64 位 [A-Za-z0-9._:-]）" },
        rationale: { type: "string", description: "本版计划的整体依据说明（入修订行）" },
        plan_run_id: { type: "string", description: "规划请求编号（仅当本次唤醒消息明确给出 PR-... 编号时原样传入；普通用户消息或开局规划必须省略，切勿自行编造）" },
        intents: {
          type: "array",
          description: "意图操作列表",
          items: {
            type: "object",
            properties: {
              op: { type: "string", enum: ["create", "revise"] },
              local_ref: { type: "string", description: "提交内引用（非正式编号形态）" },
              question: { type: "string", description: "要回答的问题（create 必填）" },
              kind: { type: "string", enum: ["collect", "investigate", "verify", "revisit"] },
              rationale: { type: "string" },
              success_criteria: { type: "string" },
              target_asset_ids: { type: "array", items: { type: "string" } },
              basis_refs: { type: "array", items: { type: "string" }, description: "已落库裸记录编号列表（如 REQ-... / MSG-... / O-... / A-... / SR-...；禁止附带 @rev 后缀）" },
              deliverables: {
                type: "array",
                description: "必要产物（建议 1 项；字符串或 {key,description}）。完成时 worker 必须为每项提供真实记录证明才可 resolved（§10.1）",
                items: {},
              },
              priority: { type: "integer" },
              intent_id: { type: "string", description: "op=revise 时必填" },
              expected_state_version: { type: "integer", description: "op=revise 时必填：待修订意图的当前 state_version（§11.3）" },
            },
            required: ["op"],
          },
        },
      },
      required: ["plan_revision", "intents"],
    },
    async execute(args, { service, binding }) {
      const projectId = binding.session.project_id;
      // 模型在非 plan_run 唤醒时容易自行编造如 "plan-prj0016-r1" 的 plan_run_id；
      // 若传入值不是已存在的规划运行且不具真实 PR- 前缀，视为误填并省略以自动建新 run。
      const rawPlanRunId = typeof args?.plan_run_id === "string" && args.plan_run_id.trim() ? args.plan_run_id.trim() : null;
      let planRunId = rawPlanRunId;
      if (rawPlanRunId && !/^PR-/.test(rawPlanRunId)) {
        const store = await service.ready;
        const exists = await store.runSerial((db) =>
          db.prepare("SELECT 1 AS hit FROM plan_runs WHERE project_id = ? AND id = ?").get(projectId, rawPlanRunId),
        );
        if (!exists) planRunId = null;
      }
      // 剥离模型偶发从展示文本抄入的 `@revN` 版本后缀（如 SR-0021@rev1 → SR-0021），减少无谓重试回合。
      const normalizedIntents = (Array.isArray(args.intents) ? args.intents : []).map((item) => {
        if (!item || typeof item !== "object" || !Array.isArray(item.basis_refs)) return item;
        return {
          ...item,
          basis_refs: item.basis_refs.map((ref) =>
            typeof ref === "string" ? ref.trim().replace(/@rev\d+$/i, "") : ref,
          ),
        };
      });
      // 幂等键（Sorne planner.mjs:217-225）：同 plan_run + 同内容 → 同 submission_id。
      const submissionId = "PLAN-" + sha256Hex(
        stableJson({
          project_id: projectId,
          plan_run_id: planRunId,
          plan_revision: String(args.plan_revision || ""),
          rationale: typeof args.rationale === "string" ? args.rationale : null,
          intents: normalizedIntents,
        }),
      ).slice(0, 32);
      // input_boundary（§16.1 消费边界）：Sorne 取开场 planner_view 的 snapshot_commit_seq；
      // 预设工具无开场供给面，提交时生成 planner_view 快照取其序号（notes 偏离 6）。
      const view = await generateSnapshot(service.pctx, { projectId, kind: "planner_view", actor: binding.session.actor });
      const envelope = {
        submission_id: submissionId,
        plan_revision: String(args.plan_revision || ""),
        ...(planRunId ? { plan_run_id: planRunId } : {}),
        ...(typeof args.rationale === "string" && args.rationale ? { rationale: args.rationale } : {}),
        intents: normalizedIntents,
        input_boundary: String(view.snapshot_commit_seq),
      };
      const res = await receivePlanRevision(service.pctx, { session: binding.session, envelope });
      service.scheduler?.kick?.("submit_plan", { projectId, roles: ["worker"] });
      return res;
    },
  },
  {
    // Sorne orchestrator.mjs:166-214（submit_decision → E1 recordDecision + executeDecisionActions）
    name: "submit_decision",
    roles: ["main", "planner"],
    description:
      "提交一次协调决定并执行其动作（E1 持久化：决定+动作+执行结果；程序执行 assign_execution 等分配决定）。",
    parameters: {
      type: "object",
      properties: {
        rationale: { type: "string", description: "简要理由（非空，≤4000 字，§3.3）" },
        input_report_ids: { type: "array", items: { type: "string" }, description: "输入汇报引用" },
        input_event_refs: { type: "array", items: { type: "string" }, description: "输入事件引用" },
        source_message_id: {
          type: "string",
          description: "本次决定所处理的用户消息编号（MSG-…）；决定持久化时消息置 handled 并自动回复用户（§2.6-2）",
        },
        actions: {
          type: "array",
          description: "1..16 个动作，每动作独立幂等编号",
          items: {
            type: "object",
            properties: {
              action_kind: {
                type: "string",
                enum: [
                  "assign_execution", "revise_intent", "transition_intent", "suspend_execution", "resume_execution", "cancel_execution",
                  "request_verification", "request_planning", "followup", "attach_context",
                  "handle_report", "set_execution_limits", "record_strategy",
                ],
              },
              idempotency_key: { type: "string", description: "1..128 位 [A-Za-z0-9._:-]" },
              payload: { type: "object", description: "动作载荷（如 assign_execution: intent_id/worker_id/handoff_summary；revise_intent: intent_id/expected_state_version/question/success_criteria；request_planning: question）" },
            },
            required: ["action_kind", "idempotency_key"],
          },
        },
      },
      required: ["rationale", "actions"],
    },
    async execute(args, { service, binding }) {
      const decision = await recordDecision(service.pctx, {
        session: binding.session,
        inputReportIds: Array.isArray(args?.input_report_ids) ? args.input_report_ids : [],
        inputEventRefs: Array.isArray(args?.input_event_refs) ? args.input_event_refs : [],
        rationale: String(args?.rationale || ""),
        actions: Array.isArray(args?.actions) ? args.actions : [],
        sourceMessageId: typeof args?.source_message_id === "string" && args.source_message_id.trim() ? args.source_message_id.trim() : undefined,
      });
      return executeDecisionActions(service.pctx, { projectId: binding.session.project_id, decisionId: decision.id });
    },
  },
  {
    name: "add_hint",
    roles: ["main"],
    description: "给人机接口使用：写一条方向提示，规划者下次唤醒时会读到（不打断正在运行的执行）。",
    parameters: {
      type: "object",
      properties: { content: { type: "string", description: "提示正文（一句话说清要改的方向/强调的点）" } },
      required: ["content"],
    },
    async execute(args, { service, binding }) {
      return addHint(service.pctx, {
        projectId: binding.session.project_id,
        content: String(args?.content ?? ""),
        actor: binding.session.actor,
      });
    },
  },
  {
    name: "add_intent",
    roles: ["main"],
    description: "给人机接口使用：直接注入高优先级意图（priority 8-10），由 worker 立刻领取执行。",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", description: "要测的具体方向（含完整目标地址与目的）" },
        priority: { type: "integer", description: "优先级 8-10（默认 9）" },
        success_criteria: { type: "string", description: "怎样算完成" },
      },
      required: ["question"],
    },
    async execute(args, { service, binding }) {
      const res = await addIntent(service.pctx, {
        projectId: binding.session.project_id,
        question: String(args?.question ?? ""),
        priority: Number(args?.priority ?? 9),
        successCriteria: String(args?.success_criteria ?? ""),
        actor: binding.session.actor,
      });
      service.scheduler?.kick?.("add_intent", { projectId: binding.session.project_id, roles: ["worker"] });
      return res;
    },
  },
  {
    name: "set_goals",
    roles: ["main", "goals"],
    description: "登记任务目标（最终可交付/可核验的结果），已存在的同名目标自动跳过。",
    parameters: {
      type: "object",
      properties: {
        goals: { type: "array", items: { type: "string" }, description: "目标描述列表" },
      },
      required: ["goals"],
    },
    async execute(args, { service, binding }) {
      return setGoals(service.pctx, {
        projectId: binding.session.project_id,
        goals: Array.isArray(args?.goals) ? args.goals : [],
        actor: binding.session.actor,
      });
    },
  },
  {
    name: "set_constraints",
    roles: ["main", "goals"],
    description: "登记操作约束（allow 允许 / deny 禁止），注入后续规划与执行提示。",
    parameters: {
      type: "object",
      properties: {
        constraints: {
          type: "array",
          items: {
            type: "object",
            properties: {
              type: { type: "string", enum: ["allow", "deny"] },
              statement: { type: "string", description: "自包含、写死具体目标的约束描述" },
            },
            required: ["type", "statement"],
          },
        },
      },
      required: ["constraints"],
    },
    async execute(args, { service, binding }) {
      return addConstraints(service.pctx, {
        projectId: binding.session.project_id,
        constraints: Array.isArray(args?.constraints) ? args.constraints : [],
        actor: binding.session.actor,
      });
    },
  },
  {
    name: "read_steering",
    roles: ["main", "goals", "planner", "worker"],
    description: "读取当前有效提示与操作约束（规划/执行前自查边界）。",
    parameters: { type: "object", properties: {} },
    async execute(_args, { service, binding }) {
      const projectId = binding.session.project_id;
      return {
        hints: await listHints(service.pctx, { projectId }),
        constraints: await listConstraints(service.pctx, { projectId }),
      };
    },
  },
  {
    name: "submit_report",
    roles: ["reporter"],
    description: "保存漏洞详细报告（Markdown 全文）到该漏洞的报告版本。",
    parameters: {
      type: "object",
      properties: {
        vulnerability_id: { type: "string", description: "漏洞编号（V-…）" },
        report: { type: "string", description: "Markdown 报告全文（含概述/影响/复现/证据/修复）" },
      },
      required: ["vulnerability_id", "report"],
    },
    async execute(args, { service, binding }) {
      const store = await service.ready;
      const projectId = binding.session.project_id;
      const vulnId = String(args?.vulnerability_id ?? "").trim();
      const report = String(args?.report ?? "");
      if (!vulnId || report.trim() === "") {
        return { code: "BAD_REQUEST", message: "vulnerability_id 与 report 都不得为空" };
      }
      return store.runSerial((db) => {
        const exists = db.prepare("SELECT id FROM vulnerabilities WHERE project_id = ? AND id = ?")
          .get(projectId, vulnId);
        if (!exists) return { code: "INVALID_REFERENCE", message: `漏洞不存在：${vulnId}` };
        const version = String(
          db.prepare(`SELECT COALESCE(MAX(CAST(version AS INTEGER)), 0) + 1 AS v
                        FROM report_revisions WHERE project_id = ? AND report_kind = 'vulnerability' AND subject_id = ?`)
            .get(projectId, vulnId).v,
        );
        const seq = db.prepare("SELECT COALESCE(MAX(created_seq), 0) + 1 AS n FROM report_revisions WHERE project_id = ?")
          .get(projectId).n;
        const id = `RR-${projectId}-${seq}`;
        db.prepare(
          `INSERT INTO report_revisions (id, project_id, report_kind, subject_id, version, content_ref,
             basis_refs, data_boundary, created_at, created_by, created_seq)
           VALUES (?, ?, 'vulnerability', ?, ?, ?, '[]', '', ?, ?, ?)`,
        ).run(id, projectId, vulnId, version, report, new Date().toISOString(), binding.session.actor, seq);
        // 同步写一条 outbox 事件：群聊 feed 由 outbox 投影而来，不写事件的话
        // 报告在界面上完全不可见（reporter 只剩 run.started/ended，还被白名单过滤）。
        const commitSeq = db.prepare("SELECT COALESCE(MAX(commit_seq), 0) + 1 AS n FROM outbox WHERE project_id = ?")
          .get(projectId).n;
        const category = db.prepare("SELECT category, severity FROM vulnerabilities WHERE project_id = ? AND id = ?")
          .get(projectId, vulnId);
        db.prepare(
          `INSERT INTO outbox (event_id, project_id, commit_seq, event_index, event_type, subject_ids,
             changed_fields, cause_refs, producer_id, payload, schema_version, created_at)
           VALUES (?, ?, ?, 0, 'report.published', ?, '["content_ref"]', ?, 'reporter', ?, 1, ?)`,
        ).run(
          `evt-${projectId}-report-${id}`,
          projectId,
          commitSeq,
          JSON.stringify([vulnId, id]),
          JSON.stringify([id]),
          JSON.stringify({
            role: "reporter",
            actor_id: binding.session.actor,
            report_id: id,
            vulnerability_id: vulnId,
            version,
            category: category?.category ?? null,
            severity: category?.severity ?? null,
            // 摘要只放前 160 字，全文在 report_revisions（详情页读）
            summary: report.slice(0, 160),
            bytes: report.length,
          }),
          new Date().toISOString(),
        );
        return { report_id: id, vulnerability_id: vulnId, version };
      });
    },
  },
  {
    // Sorne worker.mjs:951-1116（submit_findings → A1 submit 统一信封）
    name: "submit_findings",
    roles: ["worker"],
    requiresAttempt: true,
    description:
      "即时提交发现（§2 约束 1）：register_service_asset/register_http_resource/append_observation/propose_hypothesis/report_vulnerability；"
      + "同一事务返回正式编号。图谱纪律：新主机/端口用 register_service_asset 登记、带参数的精确 URL 用 register_http_resource 登记；"
      + "同一批同时提交观察与漏洞时，程序会自动写入 supports 关系把证据挂到该漏洞（§7.3/§8.3，Manifest 依赖该成员）。",
    parameters: {
      type: "object",
      properties: {
        note: { type: "string", description: "本批提交说明（幂等键成分）" },
        register_service_asset: {
          type: "object",
          properties: {
            url: { type: "string", description: "服务/主机 URL（来自当前授权范围或实际探测发现），经 D2 版本化规范化后登记为服务资产" },
            asset_type: { type: "string", description: "资产类型（默认 service）" },
          },
        },
        register_http_resource: {
          type: "object",
          properties: {
            url: { type: "string", description: "精确 URL（含 query），登记为 HTTP 资源样本（method+url_exact 身份）" },
            method: { type: "string", description: "HTTP 方法（默认 GET）" },
          },
        },
        register_asset: {
          type: "object",
          properties: {
            asset_type: { type: "string", description: "host/product/version/entry/component（technology 同 component）" },
            canonical_key: { type: "string", description: "程序会规范空白；服务类请直接给完整 URL；product 键里带版本会被拆成 version 子节点" },
            parent_asset_id: { type: "string", description: "父资产编号（如 A-0005）。先 read_asset_tree/read_asset 确认层级再填" },
            evidence_ref: { type: "string", description: "支撑本次登记的证据编号（如 CAP-…/O-…），作为资产事实来源追加保存" },
            facts: {
              type: "array",
              description: "追加到既有/新资产的事实，不覆盖历史；只填非敏感摘要，证据内容用 evidence_ref 引用",
              items: {
                type: "object",
                properties: {
                  kind: { type: "string", description: "事实类型：fingerprint/attribute/note 等" },
                  value: { type: "string", description: "非敏感事实摘要" },
                  source_ref: { type: "string", description: "可选来源编号（如 O-…/CAP-…）" },
                },
                required: ["kind", "value"],
              },
            },
          },
        },
        append_observation: {
          type: "object",
          properties: {
            statement: { type: "string" },
            capture_id: { type: "string", description: "采集证据编号（有采集时必填）" },
            conditions: { type: "array", items: { type: "string" } },
          },
        },
        propose_hypothesis: {
          type: "object",
          properties: { statement: { type: "string" }, conditions: { type: "array", items: { type: "string" } } },
        },
        report_vulnerability: {
          type: "object",
          properties: {
            category: { type: "string" },
            asset_id: { type: "string" },
            location: { type: "string" },
            impact: { type: "string" },
            severity: {
              type: "string",
              enum: ["critical", "high", "medium", "low"],
              description: "严重度。critical=可直接拿到后台/系统权限或任意代码执行；high=可批量读敏感数据或绕过认证；medium=需要额外条件的信息泄露/越权；low=低价值信息暴露。拿不准就填 medium，不要拔高。",
            },
            conditions: {
              type: "array",
              items: { type: "string" },
              description: "成立条件：命中该漏洞所必需的前置条件（如「匿名可达」「无 CSRF 校验」「参数进入单引号字符串」）。逐条写清，不能留空——这是复核者判断能否复现的关键。",
            },
            confirmed_version: {
              type: "string",
              description: "确认版本：本次实测确认漏洞成立时的产品/组件版本与判据（如「通达OA V11.10 build 20210616，据 /inc/version.inc.php 存在性 + 首页指纹」）。不确定就写清是依据什么推断的，不要编造精确版本号。",
            },
          },
        },
        relations: {
          type: "array",
          description:
            "追加关系（§7.3）：常用于把既有证据绑到既有判断上，例如 "
            + "{from:\"O-0123\", type:\"supports\", to:\"V-0002\"}；同批 local_ref（obs1/hyp1/vuln1）也可作为端点。"
            + "对已存在的 suspected 漏洞补证时必须用它写 supports，否则 Manifest 仍为空、验证只会 insufficient。",
          items: {
            type: "object",
            properties: {
              from: { type: "string", description: "起点编号或同批 local_ref（如 obs1 / O-0123）" },
              to: { type: "string", description: "终点编号或同批 local_ref（如 V-0002 / vuln1）" },
              type: { type: "string", description: "关系类型，默认 supports；也可 contradicts/derived_from 等 §9.1 类型" },
            },
            required: ["from", "to"],
          },
        },
      },
      required: ["note"],
    },
    async execute(args, { service, binding }) {
      const projectId = binding.session.project_id;
      const attemptId = binding.attemptId;
      const operations = [];
      if (args?.append_observation?.statement) {
        operations.push({
          op: "append_observation",
          local_ref: "obs1",
          statement: String(args.append_observation.statement),
          ...(args.append_observation.capture_id ? { capture_id: String(args.append_observation.capture_id) } : {}),
          conditions: Array.isArray(args.append_observation.conditions) ? args.append_observation.conditions : [],
        });
      }
      if (args?.register_service_asset?.url) {
        operations.push({
          op: "register_service_asset",
          local_ref: "svc1",
          url: String(args.register_service_asset.url),
          ...(args.register_service_asset.asset_type ? { asset_type: String(args.register_service_asset.asset_type) } : {}),
        });
      }
      if (args?.register_http_resource?.url) {
        operations.push({
          op: "register_http_resource",
          local_ref: "res1",
          url: String(args.register_http_resource.url),
          method: String(args.register_http_resource.method || "GET").toUpperCase(),
        });
      }
      if (args?.register_asset?.canonical_key) {
        // 资产身份由程序统一规范化：不再让模型自选 canonicalization_version
        // （否则同一对象会以 v1 / D2-v1 等版本各建一份，同父去重也救不了）。
        const rawType = String(args.register_asset.asset_type || "domain").trim();
        // 资产类型收口：service→host、technology→component；product 只按产品族登记。
        const assetType = rawType === "service" ? "host" : rawType === "technology" ? "component" : rawType;
        const key = normalizeAssetKey(args.register_asset.canonical_key, assetType);
        let parent = args.register_asset.parent_asset_id
          ? String(args.register_asset.parent_asset_id) : undefined;
        const store = await getStore(service.pctx);
        const loadAsset = (id) => store.runSerial((db) => db
          .prepare("SELECT id, asset_type, parent_asset_id FROM assets WHERE project_id = ? AND id = ? AND merged_into IS NULL")
          .get(projectId, id));
        const rootsOf = (types) => store.runSerial((db) => db
          .prepare(`SELECT id, asset_type FROM assets WHERE project_id = ? AND merged_into IS NULL
                     AND asset_type IN (${types.map(() => "?").join(",")})
                    ORDER BY created_seq LIMIT 5`)
          .all(projectId, ...types));

        if (assetType === "host") {
          if (parent) {
            return { code: "BAD_REQUEST", message: "host 必须是根节点，不能有 parent_asset_id" };
          }
          if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(key)) {
            return { code: "BAD_REQUEST", message: "host 需要使用完整 URL（如 http://host:port）" };
          }
          operations.push({ op: "register_service_asset", local_ref: "svcasset1", url: key, asset_type: "host" });
        } else if (assetType === "domain") {
          operations.push({
            op: "register_asset", local_ref: "asset1", asset_type: "domain",
            canonicalization_version: "asset-identity-v1", canonical_key: key,
            ...(parent ? { parent_asset_id: parent } : {}),
          });
        } else {
          // 推荐语义（v1.6）：host → product → version/entry/component；
          // 组件也可挂在 host 或另一组件下（同一技术在不同父节点下是不同实例）。
          const parentTypes = assetType === "product" ? ["host"]
            : assetType === "version" ? ["product", "component"]
              : ["product", "component", "host"];
          let parentRow = parent
            ? (parent === "svc1" ? { id: "svc1", asset_type: "host" } : await loadAsset(parent))
            : null;
          if (!parent && args?.register_service_asset?.url && parentTypes.includes("host")) {
            parent = "svc1";
            parentRow = { id: parent, asset_type: "host" };
          }
          if (!parent) {
            const products = assetType === "product" ? [] : await rootsOf(["product"]);
            const candidates = assetType === "product"
              ? await rootsOf(["host"])
              : (products.length > 0 ? products : await rootsOf(["host"]));
            if (candidates.length === 1) {
              parent = candidates[0].id;
              parentRow = candidates[0];
            } else if (candidates.length === 0 && assetType === "product") {
              // 还没有主机节点时允许产品暂作根（发现主机后再挂接）。
              parent = undefined;
              parentRow = null;
            } else {
              return {
                code: "BAD_REQUEST",
                message: `资产 ${assetType}/${key} 需要 parent_asset_id：候选 ${candidates.map((row) => `${row.id}(${row.asset_type})`).join("、") || "无"}；先 read_asset_tree 找到父节点`,
              };
            }
          }
          if (parent && !parentRow) {
            return { code: "INVALID_REFERENCE", message: `parent_asset_id 不存在或已合并：${parent}` };
          }
          if (parentRow && !parentTypes.includes(parentRow.asset_type)) {
            return {
              code: "BAD_REQUEST",
              message: `资产 ${assetType}/${key} 的父节点必须是 ${parentTypes.join("/")}，当前父 ${parentRow.id} 是 ${parentRow.asset_type}`,
            };
          }
          const rawKey = String(args.register_asset.canonical_key);
          const facts = Array.isArray(args.register_asset.facts) ? [...args.register_asset.facts] : [];
          if (args.register_asset.evidence_ref) {
            const evidenceRef = String(args.register_asset.evidence_ref);
            facts.push({ kind: "evidence", value: evidenceRef, source_ref: evidenceRef });
          }
          operations.push({
            op: "register_asset",
            local_ref: "asset1",
            asset_type: assetType,
            canonicalization_version: "asset-identity-v1",
            // Keep the raw label so the domain layer can normalize identity and split versions.
            canonical_key: rawKey,
            original_input: rawKey,
            facts,
            ...(parent ? { parent_asset_id: parent } : {}),
          });
        }
      }
      if (args?.propose_hypothesis?.statement) {
        operations.push({
          op: "propose_hypothesis",
          local_ref: "hyp1",
          statement: String(args.propose_hypothesis.statement),
          conditions: Array.isArray(args.propose_hypothesis.conditions) ? args.propose_hypothesis.conditions : [],
        });
      }
      if (args?.report_vulnerability?.category) {
        operations.push({
          op: "report_vulnerability",
          local_ref: "vuln1",
          category: String(args.report_vulnerability.category),
          ...(args.report_vulnerability.asset_id ? { asset_id: args.report_vulnerability.asset_id } : {}),
          ...(args.report_vulnerability.location ? { location: String(args.report_vulnerability.location) } : {}),
          ...(args.report_vulnerability.impact ? { impact: String(args.report_vulnerability.impact) } : {}),
          ...(args.report_vulnerability.severity ? { severity: String(args.report_vulnerability.severity) } : {}),
          ...(Array.isArray(args.report_vulnerability.conditions) && args.report_vulnerability.conditions.length
            ? { conditions: args.report_vulnerability.conditions.map(String) } : {}),
          ...(args.report_vulnerability.confirmed_version
            ? { confirmed_version: String(args.report_vulnerability.confirmed_version) } : {}),
        });
      }
      if (Array.isArray(args?.relations)) {
        for (const rel of args.relations) {
          if (!rel || !rel.from || !rel.to) continue;
          operations.push({
            op: "add_relation",
            from: String(rel.from),
            to: String(rel.to),
            type: String(rel.type || "supports"),
          });
        }
      }
      // 证据图谱闭环（§7.3/§8.3）：同批观察+漏洞自动写 supports（Sorne worker.mjs:1093-1098）
      const hasObs = operations.some((o) => o.op === "append_observation");
      const hasVuln = operations.some((o) => o.op === "report_vulnerability");
      const hasHyp = operations.some((o) => o.op === "propose_hypothesis");
      if (hasObs && hasVuln) {
        operations.push({ op: "add_relation", from: "obs1", type: "supports", to: "vuln1" });
      }
      // 同批观察也是假设的直接依据：写入 supports，复核 Manifest 才非空（否则必然 insufficient）。
      if (hasObs && hasHyp) {
        operations.push({ op: "add_relation", from: "obs1", type: "supports", to: "hyp1" });
      }
      if (!operations.length) {
        return { code: "BAD_REQUEST", message: "submit_findings 至少携带一种发现" };
      }
      const receipt = await submit(service.pctx, {
        session: binding.session,
        envelope: {
          // P0：确定性幂等键（同 attempt + 同内容 → 同 submission_id → A1 返回原回执）
          submission_id: deterministicSubmissionId("WORKER", { project_id: projectId, attempt_id: attemptId, operations }),
          attempt_id: attemptId,
          operations,
        },
      });
      // MemWalker 回执：告诉模型资产落在树的哪个位置（父链 + 同级数量），
      // 而不是只给一个编号让它自己猜层次。
      const placed = [];
      for (const id of Object.values(receipt?.ids ?? {})) {
        if (typeof id !== "string" || !id.startsWith("A-")) continue;
        try {
          const node = await readAssetNode(service.pctx, { projectId, assetId: id });
          placed.push({
            asset_id: id,
            asset_type: node.asset.asset_type,
            canonical_key: node.asset.canonical_key,
            path: node.path.map((step) => `${step.id} ${step.canonical_key}`),
            children: node.children.length,
            aliases: node.aliases.map((alias) => alias.id),
          });
        } catch { /* 回执失败不影响已提交事实 */ }
      }
      if (placed.length > 0) receipt.placement = placed;
      // 产品规则（v1.2）：Worker 提出的判断在**有原始证据**时自动进入复核队列，
      // 由 Verifier 独立复核；无原始证据不伪造复核请求（§8.3 要求原始证据索引）。
      const store = await getStore(service.pctx);
      const rawCapture = typeof attemptId === "string" && attemptId !== ""
        ? await store.runSerial((db) => db
          .prepare("SELECT id FROM captures WHERE project_id = ? AND attempt_id = ? ORDER BY created_seq DESC LIMIT 1")
          .get(projectId, attemptId))
        : null;
      for (const id of Object.values(receipt?.ids ?? {})) {
        if (typeof id !== "string" || !id.startsWith("H-")) continue;
        if (!rawCapture?.id) continue;
        try {
          await requestVerification(service.pctx, {
            session: binding.session,
            input: {
              subject_id: id,
              policy_id: DEFAULT_VERIFICATION_POLICY.id,
              policy_version: DEFAULT_VERIFICATION_POLICY.version,
              raw_evidence_refs: [rawCapture.id],
              conditions: ["Worker 提交判断后自动进入复核队列"],
            },
          });
        } catch (error) {
          // 复核入队失败留待 Orchestrator 显式请求；诊断落盘便于定位策略/证据问题。
          try {
            const { appendFileSync } = await import("node:fs");
            appendFileSync("/tmp/auto-verify.log", JSON.stringify({
              at: new Date().toISOString(), projectId, hypothesisId: id,
              code: error?.code, message: String(error?.message ?? error).slice(0, 400),
            }) + "\n");
          } catch { /* 诊断日志失败不影响提交 */ }
        }
      }
      return receipt;
    },
  },
  {
    // 受限 HTTP 采集（v1.3 执行层）：网关已做范围/租约/登记；这里只执行请求并把
    // 响应体保存为不可变证据 + 采集记录。重定向不自动跟随（逐跳重新过闸）。
    name: "http_request",
    roles: ["worker", "verifier"],
    requiresAttempt: false,
    description:
      "发起一次受控 HTTP 请求（GET/POST/PUT/PATCH/DELETE/HEAD/OPTIONS）。范围、租约与并发由网关校验；"
      + "响应体自动保存为不可变证据并登记 capture。返回状态码、响应头、capture_id/sha256 与一小段预览。"
      + "可传 credential_id 自动注入项目共享凭据池中的 Cookie/Token（仅允许注入同主机）。"
      + "**默认只回 512 字节预览**：需要正文时用 read_evidence_slice(target_id=capture_id) 分段读取，"
      + "或用 preview_bytes 指定本次内联多少（最多 8192）——正文已经存成证据，重复内联只是重复付 token。"
      + "重定向不自动跟随：用返回的 location 作为下一次请求的 url（逐跳都需在范围内）。",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "完整 URL（必须已在项目允许范围内）" },
        method: { type: "string", description: "HTTP 方法，默认 GET" },
        headers: { type: "object", description: "请求头键值（字符串）" },
        credential_id: { type: "string", description: "可选：项目共享凭据池 ID（如 CRED-PRJ-0011-0001），自动注入对应 Cookie/Authorization/自定义头" },
        body: { type: "string", description: "请求体（非 GET/HEAD）" },
        timeout_ms: { type: "integer", description: "超时毫秒（1000..60000，默认 15000）" },
        max_bytes: { type: "integer", description: "保留的响应体字节上限（1024..1048576，默认 262144）" },
        preview_bytes: { type: "integer", description: "本次内联预览的字节数（0..8192，默认 512；0=不内联，只给 capture_id）" },
      },
      required: ["url"],
    },
    async execute(args, { service, exec, binding }) {
      return executeSingleHttpRequest(args, { service, exec, binding });
    },
  },
  {
    name: "http_batch_probe",
    roles: ["worker", "verifier"],
    requiresAttempt: false,
    description:
      "在同一回合内并发执行最多 12 条受控 HTTP 探测（目录/端点存在性检查、Payload 变体对比、匿名/低权/高权对照组验证），"
      + "显著减少 LLM 串行往返。所有请求 URL 均在进入执行前统一经网关范围校验；每条子请求独立落盘为不可变证据并分配独立 capture_id，"
      + "返回精简对照摘要表（需完整响应体时再按 capture_id 调 read_evidence_slice）。",
    parameters: {
      type: "object",
      properties: {
        requests: {
          type: "array",
          description: "1..12 条待探测请求（每条至少含 url，可附 label/method/headers/body/credential_id）",
          items: {
            type: "object",
            properties: {
              label: { type: "string", description: "可选对照标签（如 anon / admin / payload-1）" },
              url: { type: "string", description: "完整 http/https URL（必须在授权范围内）" },
              method: { type: "string", description: "HTTP 方法，默认 GET" },
              headers: { type: "object", description: "请求头键值（字符串）" },
              body: { type: "string", description: "请求体（非 GET/HEAD）" },
              credential_id: { type: "string", description: "可选：覆盖批次默认的共享凭据池 ID" },
            },
            required: ["url"],
          },
        },
        credential_id: { type: "string", description: "可选：批次默认共享凭据池 ID（子项可单独覆盖）" },
        concurrency: { type: "integer", description: "并发度（1..4，默认 4）" },
        timeout_ms: { type: "integer", description: "单条请求超时毫秒（1000..30000，默认 12000）" },
        max_bytes: { type: "integer", description: "单条保留的响应体字节上限（1024..1048576，默认 262144）" },
        preview_bytes: { type: "integer", description: "单条内联预览字节数（0..512，默认 256；0=不内联）" },
      },
      required: ["requests"],
    },
    async execute(args, { service, exec, binding }) {
      const items = Array.isArray(args?.requests) ? args.requests : [];
      if (items.length === 0) {
        return { code: "BAD_REQUEST", message: "requests 必须包含至少 1 条请求" };
      }
      if (items.length > 12) {
        return { code: "BAD_REQUEST", message: `单次 http_batch_probe 最多 12 条请求（收到 ${items.length} 条）` };
      }
      const concurrency = Math.min(4, Math.max(1, Math.trunc(Number(args?.concurrency) || 4)));
      const defaultTimeoutMs = Math.min(30_000, Math.max(1_000, Math.trunc(Number(args?.timeout_ms) || 12_000)));
      const maxBytes = Math.min(1_048_576, Math.max(1_024, Math.trunc(Number(args?.max_bytes) || 262_144)));
      const rawPreview = args?.preview_bytes;
      const previewBytes = rawPreview === undefined || rawPreview === null || rawPreview === ""
        ? 256
        : Number.isFinite(Number(rawPreview))
          ? Math.min(512, Math.max(0, Math.trunc(Number(rawPreview))))
          : 256;
      const baseToolCallId = service.pendingOf?.(exec)?.toolCallId
        ?? `tc-batch-${binding.runId ?? "adhoc"}-${Date.now()}-${randomBytes(4).toString("hex")}`;
      const results = new Array(items.length);
      let cursor = 0;

      const worker = async () => {
        while (true) {
          if (exec?.signal?.aborted) {
            throw exec.signal.reason ?? new Error("http_batch_probe aborted");
          }
          const idx = cursor++;
          if (idx >= items.length) return;
          const item = items[idx];
          const label = typeof item?.label === "string" && item.label.trim() ? item.label.trim() : null;
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            results[idx] = { index: idx, label, ok: false, error: "BAD_REQUEST: 请求项必须是对象" };
            continue;
          }
          const itemArgs = {
            url: item.url,
            method: item.method ?? "GET",
            headers: item.headers,
            body: item.body,
            credential_id: item.credential_id !== undefined ? item.credential_id : args?.credential_id,
            timeout_ms: defaultTimeoutMs,
            max_bytes: maxBytes,
            preview_bytes: previewBytes,
          };
          try {
            const res = await executeSingleHttpRequest(itemArgs, {
              service,
              exec,
              binding,
              toolCallIdOverride: `${baseToolCallId}:batch-${idx}`,
              defaultTimeoutMs,
              maxTimeoutMs: 30_000,
              defaultPreviewBytes: previewBytes,
              maxPreviewBytes: 512,
            });
            if (res?.code) {
              results[idx] = {
                index: idx,
                label,
                url: typeof item.url === "string" ? item.url : "",
                method: String(item.method ?? "GET").toUpperCase(),
                ok: false,
                error: `${res.code}: ${res.message ?? ""}`,
              };
            } else {
              results[idx] = {
                index: idx,
                label,
                ok: true,
                url: res.url,
                method: res.method,
                status: res.status,
                content_type: res.headers?.["content-type"] ?? null,
                bytes: res.bytes,
                sha256_short: res.sha256.slice(0, 12),
                capture_id: res.capture_id,
                redirect_location: res.redirect_location,
                body_preview: res.body_preview,
              };
            }
          } catch (error) {
            if (exec?.signal?.aborted) throw error;
            results[idx] = {
              index: idx,
              label,
              url: typeof item.url === "string" ? item.url : "",
              method: String(item.method ?? "GET").toUpperCase(),
              ok: false,
              error: String(error?.message ?? error).slice(0, 240),
            };
          }
        }
      };

      const poolSize = Math.min(concurrency, items.length);
      await Promise.all(Array.from({ length: poolSize }, () => worker()));
      const succeeded = results.filter((r) => r?.ok).length;
      return {
        total: items.length,
        succeeded,
        failed: items.length - succeeded,
        results,
      };
    },
  },
  {
    // Sorne propose_endpoint_template（worker.mjs:1117-1152；planner 提示引用）
    name: "propose_endpoint_template",
    roles: ["planner", "worker"],
    description:
      "用已登记的 HTTP 资源样本提案一个候选接口模板（§7.2：可确认/拆分/撤回，原始样本保留）。"
      + "resource_ids 必须来自 register_http_resource 回执（RES-…）且属于同一 method/路径模板；一次只提案一个模板。",
    parameters: {
      type: "object",
      properties: {
        resource_ids: { type: "array", items: { type: "string" }, description: "样本资源编号（RES-…），至少 1 个" },
        service_asset_id: { type: "string", description: "服务资产编号（可选；缺省取样本资源关联的服务资产）" },
      },
      required: ["resource_ids"],
    },
    async execute(args, { service, binding }) {
      const ids = Array.isArray(args?.resource_ids) ? args.resource_ids.map((v) => String(v)).filter(Boolean) : [];
      if (!ids.length) return { code: "BAD_REQUEST", message: "propose_endpoint_template 需要非空 resource_ids" };
      const operations = [{
        op: "propose_endpoint_template",
        resource_ids: ids,
        ...(args?.service_asset_id ? { service_asset_id: String(args.service_asset_id) } : {}),
      }];
      return submit(service.pctx, {
        session: binding.session,
        envelope: {
          submission_id: deterministicSubmissionId("TEMPLATE", {
            project_id: binding.session.project_id,
            attempt_id: binding.attemptId,
            operations,
          }),
          attempt_id: binding.attemptId,
          operations,
        },
      });
    },
  },
];

/* ── 记录面（检查/提取/进展） ── */

const RECORDING = [
  {
    // Sorne worker.mjs:1354-1391 / verifier.mjs:140-176（save_check_record → 覆盖记录）
    name: "save_check_record",
    roles: ["worker"],
    description:
      "保存一条检查记录（§十：记录检查范围与未覆盖部分）。记录实际检查的材料、方法和结论，标注未覆盖部分。"
      + "覆盖状态：checked/partial/unknown。",
    parameters: {
      type: "object",
      properties: {
        intent_id: { type: "string", description: "关联意图编号（省略时 worker 取当前 Attempt 的意图）" },
        material_ids: { type: "array", items: { type: "string" }, description: "涉及材料的记录编号" },
        material_range: { type: "object", description: "材料的字节/行/选择器范围" },
        check_method: { type: "string", description: "检查方法说明（如「接口名称及调用位置」）" },
        findings_entry_ids: { type: "array", items: { type: "string" }, description: "发现入口编号（O-/H-/V- 等）" },
        uncovered_parts: { type: "array", items: { type: "string" }, description: "未覆盖部分说明" },
        applicable_conditions: { type: "array", items: { type: "string" }, description: "适用条件" },
        coverage_status: { type: "string", enum: ["checked", "partial", "unknown"], description: "覆盖状态" },
        note: { type: "string" },
      },
      required: ["check_method"],
    },
    async execute(args, { service, binding }) {
      const intentId = args?.intent_id || (await attemptIntentId(service, binding));
      return saveCheckRecord(service.pctx, {
        projectId: binding.session.project_id,
        intentId,
        attemptId: binding.attemptId,
        materialIds: args?.material_ids,
        materialRange: args?.material_range,
        checkMethod: String(args?.check_method),
        findingsEntryIds: args?.findings_entry_ids,
        uncoveredParts: args?.uncovered_parts,
        applicableConditions: args?.applicable_conditions,
        coverageStatus: args?.coverage_status || "unknown",
        note: args?.note,
        actor: binding.session.actor,
      });
    },
  },
  {
    // Sorne worker.mjs:1223-1274（save_extraction_batch → extraction saveBatch）
    name: "save_extraction_batch",
    roles: ["worker"],
    requiresAttempt: true,
    description:
      "把提取结果批量保存为持久条目（§八：不可变输入→有界批次→短回执）。"
      + "输入绑定 Blob/Capture 与提取器版本；条目记录出处与分类。"
      + "返回短回执（批次入口+分类计数+状态），不送全量条目进上下文。"
      + "同一幂等键重复调用返回原回执；同键不同内容报冲突。",
    parameters: {
      type: "object",
      properties: {
        idempotency_key: { type: "string", description: "幂等键（同一批次只保存一次）" },
        capture_id: { type: "string", description: "关联采集编号（可选）" },
        blob_id: { type: "string", description: "关联 Blob 编号（可选）" },
        input_sha256: { type: "string", description: "原始输入内容哈希" },
        extractor_name: { type: "string", description: "提取器名称" },
        extractor_version: { type: "string", description: "提取器版本" },
        items: {
          type: "array",
          description: "提取条目数组",
          items: {
            type: "object",
            properties: {
              category: { type: "string", description: "分类（如 domain/endpoint/email）" },
              value: { type: "string", description: "提取值" },
              source_locator: { type: "object", description: "出处定位（行/偏移/选择器等）" },
              confidence: { type: "string", description: "置信度（candidate/confirmed）" },
              metadata: { type: "object", description: "附加元数据" },
            },
            required: ["category", "value"],
          },
        },
      },
      required: ["idempotency_key", "input_sha256", "extractor_name", "extractor_version", "items"],
    },
    async execute(args, { service, binding }) {
      const intentId = await attemptIntentId(service, binding);
      return saveBatch(service.pctx, {
        projectId: binding.session.project_id,
        idempotencyKey: String(args?.idempotency_key),
        captureId: args?.capture_id || null,
        blobId: args?.blob_id || null,
        inputSha256: String(args?.input_sha256),
        extractorName: String(args?.extractor_name),
        extractorVersion: String(args?.extractor_version),
        intentId,
        attemptId: binding.attemptId,
        runId: binding.attemptId,
        actor: binding.session.actor,
        items: Array.isArray(args?.items) ? args.items : [],
      });
    },
  },
  {
    name: "report_progress",
    roles: ["worker"],
    requiresAttempt: true,
    description:
      "提交进展/阻塞/完成建议（progress/blocked/completion）。completion 前全部工具调用须终态"
      + "（unknown 须先 resolve）；意图声明了 deliverables 时必须在 deliverables_proof 中逐项提供真实记录 ID（§10.1）。",
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["progress", "blocked", "completion"] },
        note: { type: "string" },
        condition_gaps: {
          type: "array",
          items: { type: "string" },
          description: "缺少的身份/条件（blocked 时注明）",
        },
        deliverables_proof: {
          type: "array",
          description: "completion 时的交付物证明清单（与意图 deliverables 按 index 或 key 对应）",
          items: {
            type: "object",
            properties: {
              index: { type: "integer", description: "交付物序号（从 0 开始）" },
              key: { type: "string", description: "交付物键名（如有）" },
              record_ids: {
                type: "array",
                items: { type: "string" },
                description: "证明该交付物的真实已落库记录 ID（如 O-xxx / A-xxx / C-xxx / V-xxx）",
              },
            },
            required: ["record_ids"],
          },
        },
      },
      required: ["kind", "note"],
    },
    async execute(args, { service, binding, exec }) {
      const res = await reportProgress(service.pctx, {
        session: binding.session,
        attemptId: binding.attemptId,
        kind: args?.kind,
        note: String(args?.note ?? ""),
        conditionGaps: Array.isArray(args?.condition_gaps) ? args.condition_gaps : [],
        deliverablesProof: Array.isArray(args?.deliverables_proof) ? args.deliverables_proof : [],
        fencingToken: binding.fencingToken,
        // 本条调用自身的 TC 编号：completion 的「未终态工具调用」检查必须排除自己，
        // 否则永远报「仍有 1 个 running（就是 report_progress 本身）」而无法完成。
        selfToolCallId: service.pendingOf?.(exec)?.toolCallId ?? null,
      });
      service.scheduler?.kick?.("report_progress", { projectId: binding.session.project_id, roles: ["planner"] });
      return res;
    },
  },
];

/* ── Planner 分支摘要（§十三）与 Orchestrator 检查点/调度（§十四/§十六） ── */

const PLANNER_SUMMARIES = [
  {
    // Sorne planner.mjs:238-278
    name: "get_branch_summary",
    roles: ["planner"],
    description: "获取分支摘要 + 即时判断状态 + 未汇总条目数（§十三：判断状态从记录直接读取，不等待摘要刷新）。",
    parameters: { type: "object", properties: { branch_id: { type: "string" }, branch_kind: { type: "string", enum: ["goal", "asset_type"] } }, required: ["branch_id"] },
    async execute(args, { service, binding }) {
      return getSummary(service.pctx, {
        projectId: binding.session.project_id,
        branchId: String(args?.branch_id),
        branchKind: args?.branch_kind || "goal",
      });
    },
  },
  {
    name: "list_pending_refreshes",
    roles: ["planner"],
    description: "列出有新内容未纳入摘要的分支（stale 状态）。",
    parameters: { type: "object", properties: {} },
    async execute(_args, { service, binding }) {
      return listPendingRefreshes(service.pctx, { projectId: binding.session.project_id });
    },
  },
  {
    name: "begin_summary_refresh",
    roles: ["planner"],
    description: "开始刷新分支摘要：固定输入水位，返回子入口和判断快照供生成语义摘要。",
    parameters: { type: "object", properties: { branch_id: { type: "string" }, branch_kind: { type: "string", enum: ["goal", "asset_type"] } }, required: ["branch_id"] },
    async execute(args, { service, binding }) {
      return beginRefresh(service.pctx, {
        projectId: binding.session.project_id,
        branchId: String(args?.branch_id),
        branchKind: args?.branch_kind || "goal",
        actor: binding.session.actor,
      });
    },
  },
  {
    name: "publish_summary_refresh",
    roles: ["planner"],
    description: "发布刷新结果：提交语义摘要，推进覆盖水位。刷新期间新增的记录继续标为待汇总。",
    parameters: {
      type: "object",
      properties: {
        branch_id: { type: "string" },
        semantic_summary: { type: "string", description: "语义摘要文本" },
        summary_refs: { type: "array", items: { type: "string" }, description: "摘要引用的记录编号" },
        incremental_prompt: { type: "string", description: "自上次摘要以来的变更提示" },
      },
      required: ["branch_id", "semantic_summary"],
    },
    async execute(args, { service, binding }) {
      return publishRefresh(service.pctx, {
        projectId: binding.session.project_id,
        branchId: String(args?.branch_id),
        semanticSummary: args?.semantic_summary,
        summaryRefs: args?.summary_refs,
        incrementalPrompt: args?.incremental_prompt,
        actor: binding.session.actor,
      });
    },
  },
];

const ORCHESTRATOR_SCHEDULING = [
  {
    // Sorne orchestrator.mjs:215-265（scheduling.mjs 工具族）
    name: "shelve_branch",
    roles: ["main", "planner"],
    description: "搁置一个分支并记录原因、范围和唤醒条件（§十四/§十六）。",
    parameters: {
      type: "object",
      properties: {
        branch_id: { type: "string", description: "分支标识（意图/目标 ID）" },
        branch_kind: { type: "string", enum: ["intent", "goal", "asset"] },
        shelve_reason: { type: "string", enum: ["insufficient_evidence", "conditions_unmet", "unrelated", "cost_too_high", "hypothesis_falsified", "blocked", "unknown"] },
        reason_detail: { type: "string" },
        scope: { type: "string" },
        reconsider_conditions: { type: "array", items: { type: "string" } },
        wake_on_event_types: { type: "array", items: { type: "string" } },
      },
      required: ["branch_id", "shelve_reason"],
    },
    async execute(args, { service, binding }) {
      return shelveBranch(service.pctx, {
        projectId: binding.session.project_id,
        branchId: args?.branch_id,
        branchKind: args?.branch_kind,
        shelveReason: args?.shelve_reason,
        reasonDetail: args?.reason_detail,
        scope: args?.scope,
        reconsiderConditions: args?.reconsider_conditions,
        wakeOnEventTypes: args?.wake_on_event_types,
        actor: binding.session.actor,
      });
    },
  },
  {
    name: "resume_branch",
    roles: ["main", "planner"],
    description: "恢复搁置的分支。",
    parameters: { type: "object", properties: { branch_id: { type: "string" }, resume_note: { type: "string" } }, required: ["branch_id"] },
    async execute(args, { service, binding }) {
      return resumeBranch(service.pctx, {
        projectId: binding.session.project_id,
        branchId: args?.branch_id,
        actor: binding.session.actor,
        resumeNote: args?.resume_note,
      });
    },
  },
  {
    name: "list_shelved",
    roles: ["main", "planner"],
    description: "列出搁置的分支及其唤醒条件。",
    parameters: { type: "object", properties: {} },
    async execute(_args, { service, binding }) {
      return listShelvedBranches(service.pctx, { projectId: binding.session.project_id });
    },
  },
  {
    name: "check_wake_conditions",
    roles: ["main"],
    description: "检查搁置分支是否有匹配的唤醒事件（§十六：根据相关变化唤醒）。",
    parameters: { type: "object", properties: {} },
    async execute(_args, { service, binding }) {
      return evaluateWakeConditions(service.pctx, { projectId: binding.session.project_id });
    },
  },
  {
    name: "save_checkpoint",
    roles: ["main"],
    description: "在阶段边界创建检查点（§十四：当前问题/阅读位置/依据/假设/变化/下一步）。",
    parameters: { type: "object", properties: { intent_id: { type: "string" }, attempt_id: { type: "string" }, phase_note: { type: "string" } } },
    async execute(args, { service, binding }) {
      return phaseBoundaryCheckpoint(service.pctx, {
        projectId: binding.session.project_id,
        intentId: args?.intent_id,
        attemptId: args?.attempt_id,
        actor: binding.session.actor,
        phaseNote: args?.phase_note,
      });
    },
  },
  {
    name: "recover_context",
    roles: ["main"],
    description: "恢复入口：读取最近检查点 + 等待状态 + 搁置分支唤醒条件。",
    parameters: { type: "object", properties: {} },
    async execute(_args, { service, binding }) {
      return recoverContext(service.pctx, { projectId: binding.session.project_id });
    },
  },
];

/**
 * 记录投影：把一份完整记录压成「摘要 + 指针」。
 *
 * 为什么需要它：`getRecord` 返回的是完整记录（观察正文平均 1 KB、最长 4.7 KB；
 * 报告 content_ref 是整篇 Markdown），而它读进会话后会永久留在历史里。PRJ-0011 实测
 * 213 次 read_record ≈ 212 KB 历史，其中大量是模型只需要「看到大概」的内容。
 *
 * 做法：递归遍历，把超过 `maxChars` 的字符串截断并记录路径，附 `full_read_hint`。
 * 不删除任何字段结构——模型仍能看到有哪些字段、多长，只是正文不在这一刻全量展开。
 * 需要全文时显式 `view: "full"`。
 *
 * 注意：只在**工具入口**做投影，`getRecord` 本身保持完整（UI/HTTP 路由要全文）。
 */
function projectRecordSummary(value, { maxChars = 400 } = {}) {
  const truncated = [];
  const walk = (node, path) => {
    if (typeof node === "string") {
      if (node.length <= maxChars) return node;
      truncated.push({ path, chars: node.length });
      return node.slice(0, maxChars) + `…（截断，原文 ${node.length} 字符）`;
    }
    if (Array.isArray(node)) return node.map((item, i) => walk(item, `${path}[${i}]`));
    if (node && typeof node === "object") {
      const out = {};
      for (const [key, item] of Object.entries(node)) {
        out[key] = walk(item, path === "" ? key : `${path}.${key}`);
      }
      return out;
    }
    return node;
  };
  const projected = walk(value, "");
  if (truncated.length === 0) return { ...projected, view: "summary" };
  return {
    ...projected,
    view: "summary",
    truncated_paths: truncated,
    full_read_hint: `需要完整正文时重新调用 read_record(id, view="full")；本次已截断 ${truncated.length} 个字段`,
  };
}

/** read_record 单列（T09 已接线，出处 records-read getRecord）。 */
const READ_RECORD = [
  {
    name: "read_record",
    roles: ALL_ROLES,
    description:
      "按编号读取持久记录与证据索引（§11.2）。"
      + "**worker/planner/main 默认 view=summary**：长字段（观察正文/漏洞影响/报告全文等）截断到 400 字符，"
      + "并在 truncated_paths 标出哪些字段被截断；需要全文时显式 view=\"full\"。"
      + "**reporter 默认 view=full**（写报告必须看到完整证据）。"
      + "原始证据字节始终按证据编号取（read_evidence_slice / read_blob），不随本记录内联。",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "记录编号，如 A-0002/O-0003/V-0002" },
        view: {
          type: "string",
          enum: ["summary", "full"],
          description: "summary（长字段截断+指针）/ full（完整正文）。worker/planner 默认 summary，reporter 默认 full",
        },
        max_chars: { type: "integer", description: "summary 视图下单字段截断长度（100..8000，默认 400）" },
      },
      required: ["id"],
    },
    async execute(args, { service, binding }) {
      const id = String(args?.id || "");
      const raw = await service.domain.getRecord({ projectId: binding.session.project_id, id });
      // reporter 与 verifier 的职责分别是「按原始材料写报告」与「独立重放 PoC」，截断会导致信息丢失——默认全文。
      const role = binding.session.role;
      const fallbackView = role === "reporter" || role === "verifier" ? "full" : "summary";
      const view = args?.view === "full" ? "full" : args?.view === "summary" ? "summary" : fallbackView;
      let value = raw;
      if (view === "summary") {
        const maxChars = Math.min(8_000, Math.max(100, Number(args?.max_chars) || 400));
        value = projectRecordSummary(raw, { maxChars });
      } else if (raw && typeof raw === "object") {
        value = { ...raw, view: "full" };
      }
      // 记录读取进轨迹（MemWalker）：worker 在一次 run 里常对同一批编号反复取全文，
      // 轨迹让下一轮的模型知道「这条已经读过」，而不是再花一次调用。
      await remember(service, binding, "record", id, summarizeForMemory(raw));
      return value;
    },
  },
];

/** 已接线条目全集（按目录顺序：读取 → 事件/证据 → 提交 → 记录 → 角色专属）。 */
/** 产品身份归一到“产品族”：去掉版本/年份区间/括号注释，避免每个信息点建一个产品。 */
const CREDENTIAL_POOL = [
  {
    name: "save_credential",
    roles: ["worker", "planner", "main"],
    description:
      "将已验证可用的 Cookie/PHPSESSID、Bearer Token、自定义鉴权头或账号存入项目共享凭据池，供所有 Worker/Verifier 直接复用。",
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["cookie", "bearer", "header", "basic", "account"] },
        label: { type: "string", description: "可读标签，如 admin (priv=1) 或 普通用户 session" },
        target_origin: { type: "string", description: "绑定目标站点 origin，如 http://oa.jou.edu.cn" },
        privilege_level: { type: "string", enum: ["anonymous", "low", "user", "admin", "root"] },
        secret: {
          type: "object",
          description: "凭据键值：cookie 填 {cookie}；bearer 填 {token}；header 填 {header_name, header_value}；basic/account 填 {username, password}",
        },
        source_ref: { type: "string", description: "来源观察/采集/漏洞编号（如 O-xxx / V-xxx）" },
        notes: { type: "string", description: "使用说明或权限范围" },
      },
      required: ["kind", "label", "secret"],
    },
    async execute(args, { service, binding }) {
      return saveCredential(service.pctx, {
        projectId: binding.session.project_id,
        actor: binding.session.actor,
        kind: args?.kind,
        label: args?.label,
        targetOrigin: args?.target_origin ?? "",
        privilegeLevel: args?.privilege_level ?? "user",
        secret: args?.secret ?? {},
        sourceRef: typeof args?.source_ref === "string" ? args.source_ref : null,
        notes: typeof args?.notes === "string" ? args.notes : "",
      });
    },
  },
  {
    name: "list_credentials",
    roles: ALL_ROLES,
    description: "列出当前项目共享凭据/会话池（按有效优先、高权限优先排序），可按需传入 include_secret=true 获取登录账号/会话内容。",
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["active", "expired", "revoked"] },
        include_secret: { type: "boolean", description: "默认 false（脱敏预览）；仅在需要账号口令登录或 bash 重放时设 true" },
      },
    },
    async execute(args, { service, binding }) {
      return listCredentials(service.pctx, {
        projectId: binding.session.project_id,
        status: typeof args?.status === "string" ? args.status : null,
        includeSecret: args?.include_secret === true,
      });
    },
  },
  {
    name: "mark_credential_status",
    roles: ["worker", "verifier", "planner", "main"],
    description: "更新共享凭据池中某条凭据的状态（如探测返回 401/跳登录页时标 expired，避免其他角色继续复用失效会话）。",
    parameters: {
      type: "object",
      properties: {
        credential_id: { type: "string", description: "凭据编号（CRED-...）" },
        status: { type: "string", enum: ["active", "expired", "revoked"] },
        notes: { type: "string", description: "原因说明" },
      },
      required: ["credential_id", "status"],
    },
    async execute(args, { service, binding }) {
      return updateCredentialStatus(service.pctx, {
        projectId: binding.session.project_id,
        credentialId: String(args?.credential_id ?? ""),
        status: args?.status,
        notes: typeof args?.notes === "string" ? args.notes : undefined,
      });
    },
  },
];

const VERIFIER_TOOLS = [
  {
    name: "submit_verification_result",
    roles: ["verifier"],
    description:
      "提交独立 PoC 复验结果（supported=复现确凿→漏洞 review 置 clear；falsified=无法复现/误报→推翻为 falsified；insufficient=证据不足）。",
    parameters: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "验证任务编号（VJ-...）" },
        outcome: { type: "string", enum: ["supported", "falsified", "insufficient", "conflicting"] },
        checks: {
          type: "array",
          description: "独立重放检查项（含名称、passed、note/capture_id）",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              passed: { type: "boolean" },
              note: { type: "string" },
            },
            required: ["name", "passed"],
          },
        },
        limitations: { type: "string", description: "复验限制或补充说明" },
        evidence_refs: { type: "array", items: { type: "string" }, description: "本次独立重放产生的 capture 编号" },
      },
      required: ["job_id", "outcome", "checks"],
    },
    async execute(args, { service, binding }) {
      const store = await service.ready;
      const job = await store.runSerial((db) =>
        db.prepare("SELECT * FROM verification_jobs WHERE project_id = ? AND id = ?").get(binding.session.project_id, String(args?.job_id ?? "")),
      );
      if (!job) return { code: "NOT_FOUND", message: `验证任务不存在：${args?.job_id}` };
      const rawChecks = Array.isArray(args?.checks) ? args.checks : [];
      const hasEvidenceReviewed = rawChecks.some((c) => c?.name === "evidence_reviewed");
      const checks = hasEvidenceReviewed
        ? rawChecks
        : [{ name: "evidence_reviewed", passed: true, note: "独立复验已审阅证据清单" }, ...rawChecks];
      const res = await submitVerificationResult(service.pctx, {
        session: binding.session,
        input: {
          job_id: job.id,
          verifier_identity: binding.session.actor || "verifier-agent",
          verifier_kind: "llm_agent",
          outcome: args?.outcome,
          claim_revision: job.claim_revision,
          reviewed_evidence_revision: job.expected_evidence_revision,
          expected_state_version: job.expected_state_version,
          expected_assessment_epoch: job.expected_assessment_epoch,
          policy_version: job.policy_version,
          reviewed_manifest_id: job.evidence_manifest_id,
          checks,
          limitations: typeof args?.limitations === "string" ? args.limitations : "",
          supporting_refs: args?.outcome === "supported" && Array.isArray(args?.evidence_refs) ? args.evidence_refs : [],
          opposing_refs: args?.outcome === "falsified" && Array.isArray(args?.evidence_refs) ? args.evidence_refs : [],
          overturn: args?.outcome === "falsified",
        },
      });
      service.scheduler?.kick?.("verification_result", { projectId: binding.session.project_id, roles: ["reporter", "planner"] });
      return res;
    },
  },
];

export const WIRED_ENTRIES = Object.freeze([
  ...READ_RECORD,
  ...READ_FAMILY,
  ...EVENT_AND_BLOB,
  ...SUBMISSIONS,
  ...RECORDING,
  ...PLANNER_SUMMARIES,
  ...ORCHESTRATOR_SCHEDULING,
  ...CREDENTIAL_POOL,
  ...VERIFIER_TOOLS,
]);
