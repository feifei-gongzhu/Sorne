/**
 * T24 —— 主群 HTTP 面（报告 §10：传输可映射到 HTTP/IPC；这里给同源 HTTP 适配）。
 *
 * 路由（前缀 /api/exploration）：
 *   GET  /projects                         项目列表（含主群频道号）
 *   GET  /projects/:id/feed?after&limit&kinds&important
 *   POST /projects/:id/messages            {content, clientMessageId?}（幂等）
 *   GET  /projects/:id/read?user=
 *   POST /projects/:id/read                {user, seq}
 *   GET  /runs/:runId/events?after         某次角色运行的可见事件（快照）
 *
 * 传输层只做「解析请求 → 调用 service.api → 写 JSON」，业务语义全在 api/域层。
 * 无 webServer 的组合（无头/测试）不注册路由，函数仍可直接被 IPC 适配调用。
 */
import { addIntent } from "@deepseek-ai/exploration-domain/lib/store/steering.mjs";
import { apiError } from "@deepseek-ai/exploration-domain/lib/errors.mjs";
import { readRun } from "@deepseek-ai/exploration-domain/lib/store/runs.mjs";
import { listStreamPartials } from "@deepseek-ai/exploration-domain/lib/store/stream-partials.mjs";
import { listModelSettings, saveModelSetting, clearModelApiKey } from "@deepseek-ai/exploration-domain/lib/store/model-settings.mjs";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { readIntentChain } from "./intent-chain.mjs";
import { readAssetTree, readAssetNode } from "@deepseek-ai/exploration-domain/lib/store/asset-tree.mjs";
import { listVulnerabilities } from "@deepseek-ai/exploration-domain/lib/store/judgements.mjs";
import { setProjectExecutionLimits } from "@deepseek-ai/exploration-domain/lib/store/record-service.mjs";
import { setVulnerabilityReview, setVulnerabilityLifecycle, LIFECYCLE_VALUES } from "@deepseek-ai/exploration-domain/lib/store/record-service.mjs";
import { setProjectScopeEnforcement } from "@deepseek-ai/exploration-domain/lib/store/record-service.mjs";
import {
  deleteCredential,
  listCredentials,
  saveCredential,
  updateCredentialStatus,
} from "@deepseek-ai/exploration-domain/lib/store/credentials.mjs";
import { readBlobBytes } from "@deepseek-ai/exploration-domain/lib/store/evidence.mjs";
import {
  ROLE_PROMPT_ROLES, getCurrentRolePrompt, listRolePromptVersions,
} from "@deepseek-ai/exploration-domain/lib/store/role-prompts.mjs";

const BASE = "/api/exploration";

/** 容错解析 JSON 文本字段（DB 中存的是字符串）。 */
function safeJson(value, fallback) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

/**
 * 构建项目内统一「旧 → 新（因 → 果）」的有向因果图。
 *
 * 解决三个历史断链问题：
 *   1. Worker 提交 observation 时只在 submissions.attempt_id 留了执行归属，relations 表里没有
 *      Intent → Observation 边；这里通过 submissions/attempts 自动补齐 produced 边。
 *   2. relations.derived_from 存的是「新意图 → 旧观察/漏洞」，方向与拓扑分层相反；
 *      这里统一按 created_seq 翻转为「上游线索 → 派生意图」，并补齐 intents.basis_refs。
 *   3. 统一方向后，无论是单个漏洞的发现路径（lineage）还是全局攻击链导图（graph），
 *      都能顺着真实因果从左到右一环套一环展开。
 */
function buildCausalGraph(db, projectId) {
  const seqMap = new Map();
  const intentRows = db.prepare(
    "SELECT id, basis_refs, created_seq FROM intents WHERE project_id = ?",
  ).all(projectId);
  for (const row of intentRows) seqMap.set(row.id, Number(row.created_seq ?? 0));

  const obsRows = db.prepare(
    "SELECT id, created_seq FROM observations WHERE project_id = ?",
  ).all(projectId);
  for (const row of obsRows) seqMap.set(row.id, Number(row.created_seq ?? 0));

  const vulnRows = db.prepare(
    "SELECT id, created_seq FROM vulnerabilities WHERE project_id = ?",
  ).all(projectId);
  for (const row of vulnRows) seqMap.set(row.id, Number(row.created_seq ?? 0));

  const edges = [];
  const edgeKeys = new Set();
  const pushEdge = (from, to, type, extra = {}) => {
    if (!from || !to || from === to) return;
    if (!seqMap.has(from) || !seqMap.has(to)) return;
    const key = `${from}|${to}|${type}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ from_id: from, to_id: to, relation_type: type, ...extra });
  };

  // 1. relations 表：supports/contradicts 保持原向，derived_from 统一为「旧 → 新」
  const relRows = db.prepare(
    `SELECT from_id, to_id, relation_type, conditions, requires_state
       FROM relations WHERE project_id = ? AND retracted_at IS NULL`,
  ).all(projectId);
  for (const row of relRows) {
    if (!seqMap.has(row.from_id) || !seqMap.has(row.to_id)) continue;
    if (row.relation_type === "derived_from") {
      const fromSeq = seqMap.get(row.from_id);
      const toSeq = seqMap.get(row.to_id);
      const shouldInvert = fromSeq > toSeq
        || (fromSeq === toSeq && row.from_id.startsWith("I-") && !row.to_id.startsWith("I-"));
      if (shouldInvert) {
        pushEdge(row.to_id, row.from_id, "derived_from", {
          conditions: row.conditions,
          requires_state: row.requires_state,
        });
      } else {
        pushEdge(row.from_id, row.to_id, "derived_from", {
          conditions: row.conditions,
          requires_state: row.requires_state,
        });
      }
    } else {
      pushEdge(row.from_id, row.to_id, row.relation_type, {
        conditions: row.conditions,
        requires_state: row.requires_state,
      });
    }
  }

  // 2. 执行产出边：Intent --produced--> Observation（经 submissions.attempt_id → attempts.intent_id）
  const producedRows = db.prepare(
    `SELECT DISTINCT a.intent_id AS from_id, o.id AS to_id
       FROM observations o
       JOIN submissions s ON s.project_id = o.project_id AND s.commit_seq = o.created_seq
       JOIN attempts a ON a.project_id = s.project_id AND a.id = s.attempt_id
      WHERE o.project_id = ?`,
  ).all(projectId);
  for (const row of producedRows) {
    pushEdge(row.from_id, row.to_id, "produced");
  }

  // 3. 规划依据边：intents.basis_refs → Intent（补齐未落入 relations 的上游线索）
  for (const row of intentRows) {
    const refs = safeJson(row.basis_refs, []);
    if (!Array.isArray(refs)) continue;
    const intentSeq = seqMap.get(row.id) ?? 0;
    for (const ref of refs) {
      if (typeof ref !== "string" || !seqMap.has(ref)) continue;
      if ((seqMap.get(ref) ?? 0) < intentSeq) {
        pushEdge(ref, row.id, "derived_from");
      }
    }
  }

  const parentsOf = new Map();
  for (const edge of edges) {
    if (!parentsOf.has(edge.to_id)) parentsOf.set(edge.to_id, []);
    parentsOf.get(edge.to_id).push(edge);
  }
  const edgePriority = (type) => {
    if (type === "supports" || type === "contradicts") return 0;
    if (type === "produced") return 1;
    return 2;
  };
  for (const list of parentsOf.values()) {
    list.sort((a, b) => edgePriority(a.relation_type) - edgePriority(b.relation_type)
      || (seqMap.get(b.from_id) ?? 0) - (seqMap.get(a.from_id) ?? 0));
  }

  return { edges, parentsOf, seqMap };
}

/**
 * 沿「旧 → 新」因果图从 targetId 向上回溯，提取最具信息量的最长发现链（防环、限深）。
 * 漏洞起点优先走 supports/contradicts 证据边，避免退化为孤立的「意图 → 漏洞」。
 */
function extractLongestCausalPath(targetId, parentsOf, { maxDepth = 10 } = {}) {
  const memo = new Map();
  const dfs = (nodeId, depth, visiting) => {
    if (depth >= maxDepth) return [nodeId];
    const cacheKey = `${nodeId}:${depth}`;
    if (memo.has(cacheKey)) return memo.get(cacheKey);
    const incoming = parentsOf.get(nodeId) ?? [];
    if (incoming.length === 0) return [nodeId];

    // 起点漏洞优先沿证据边（supports/contradicts）回溯，不直接走孤立派生边
    let candidates = incoming;
    if (depth === 0) {
      const evidenceEdges = incoming.filter((e) => e.relation_type === "supports" || e.relation_type === "contradicts");
      if (evidenceEdges.length > 0) candidates = evidenceEdges;
    }

    let best = [nodeId];
    // 限制单层分支探索数，保证大规模图下毫秒级返回
    for (const edge of candidates.slice(0, 12)) {
      if (visiting.has(edge.from_id)) continue;
      visiting.add(edge.from_id);
      const prefix = dfs(edge.from_id, depth + 1, visiting);
      visiting.delete(edge.from_id);
      if (prefix.length + 1 > best.length) {
        best = [...prefix, nodeId];
      }
    }
    memo.set(cacheKey, best);
    return best;
  };
  const visiting = new Set([targetId]);
  return dfs(targetId, 0, visiting);
}

function json(res, status, value) {
  const text = JSON.stringify(value ?? null);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(text);
}

async function readBody(req, limit = 1_000_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw apiError("BAD_REQUEST", "请求体过大");
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw apiError("BAD_REQUEST", "请求体必须是 JSON");
  }
}

function statusFor(error) {
  // 已知业务码优先于 error.status：幂等冲突/状态过时在 HTTP 语义上是 409，
  // 而域层 ApiError 自带的 status 是通用脚手架值（422）。
  switch (error?.code) {
    case "NOT_FOUND": return 404;
    case "INVALID_REFERENCE": return 404;
    case "IDEMPOTENCY_KEY_REUSED": return 409;
    case "STALE_STATE": return 409;
    case "PRECONDITION_INVALID": return 409;
    case "OWNER_HELD": return 409;
    case "BAD_REQUEST": return 400;
    default:
      return error?.status && Number.isInteger(error.status) ? error.status : 500;
  }
}

async function listProjects(service, { archived = false } = {}) {
  const store = await service.ready;
  return store.runSerial((db) => db
    .prepare(`SELECT p.id, p.name, p.status, p.created_at, p.updated_seq, p.archived_at,
                     (SELECT id FROM project_channels c WHERE c.project_id = p.id AND c.kind = 'main') AS channel_id
                FROM projects p
               WHERE ${archived ? "p.archived_at IS NOT NULL" : "p.archived_at IS NULL"}
               ORDER BY p.archived_at DESC, p.created_at DESC LIMIT 500`)
    .all()
    .map((row) => ({ ...row })));
}

/**
 * 停止项目时取消仍在运行的原生执行，并清扫 Attempt（撤销租约）。
 * 先改项目状态为 stopped 再调用本函数，sweep 才会按 §16.4 撤销执行权。
 */
async function cancelProjectRuns(service, projectId) {
  const store = await service.ready;
  const runs = await store.runSerial((db) => db
    .prepare(`SELECT id FROM agent_runs WHERE project_id = ?
               AND status IN ('planned','running','pending_verification')`)
    .all(projectId));
  let cancelled = 0;
  for (const run of runs) {
    try {
      const receipt = await service.adapter.cancel(run.id, { cause: "user" });
      if (receipt?.accepted !== false) cancelled += 1;
    } catch { /* 单条取消失败不阻断停止；运行层会按回执对账 */ }
  }
  try {
    await service.domain.sweepExecutionState(projectId);
  } catch { /* 清扫失败保留原状态，下一次 tick 重试 */ }
  return cancelled;
}

/**
 * 纯函数式请求处理（HTTP 与测试共用）。
 * @param {{ service: object, api: object, method: string, pathname: string, query: URLSearchParams, body: object }} input
 * @returns {{ status: number, body: object }}
 */
export async function handleExplorationRequest({ service, api, method, pathname, query, body = {} }) {
  if (!pathname.startsWith(BASE)) return { status: 404, body: { code: "NOT_FOUND", message: "未知路由" } };
  const rest = pathname.slice(BASE.length) || "/";
  const parts = rest.split("/").filter(Boolean);

  try {
    if (method === "POST" && parts[0] === "projects" && parts.length === 1) {
      const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : "";
      const goal = typeof body.goal === "string" ? body.goal.trim() : "";
      if (!name) throw apiError("BAD_REQUEST", "项目名称不得为空");
      if (!goal) throw apiError("BAD_REQUEST", "目标与需求不得为空（v1.2 建项要求）");
      const executionMode = body.execution_mode === "direct" ? "direct" : "campaign";
      const autoExpand = body.auto_expand !== undefined ? Boolean(body.auto_expand) : executionMode !== "direct";
      let scope = typeof body.scope === "string" ? body.scope.trim() : "";
      let deliverables = typeof body.deliverables === "string" ? body.deliverables.trim() : "";
      if (executionMode === "direct") {
        // 直通模式支持轻量建项：缺省 scope/deliverables 时自动从 goal 推导或使用单点验证默认验收。
        if (!scope) scope = goal;
        if (!deliverables) deliverables = "完成单点验证并给出真实抓包/观察证据";
      } else if (!scope || !deliverables) {
        throw apiError("BAD_REQUEST", "建项要求目标、范围与约束、交付与验收三项齐全（v1.2）");
      }
      const description = [scope ? `范围与约束：${scope}` : "", deliverables ? `交付与验收：${deliverables}` : ""]
        .filter(Boolean).join("\n");
      const created = await service.domain.createProject({
        actor: typeof body.actor === "string" ? body.actor : "user",
        name,
        task: goal,
        description,
        // v1.2：四字段分别固化为一版需求（目标/范围/交付），任务与 Worker 上下文引用该版本。
        requirement: { goal, scope, deliverables },
        // 未显式提供规则时交给域层从「范围与约束」自动提取 allow 目标。
        scopeRules: body.scopeRules ?? null,
        requestId: typeof body.requestId === "string" ? body.requestId : null,
      });
      if (!created.idempotent) {
        const store = await service.ready;
        await store.runSerial((db) => {
          db.prepare("UPDATE projects SET execution_mode = ?, auto_expand = ? WHERE id = ?")
            .run(executionMode, autoExpand ? 1 : 0, created.project.id);
        });
        created.project.execution_mode = executionMode;
        created.project.auto_expand = autoExpand ? 1 : 0;
        if (executionMode === "direct") {
          // 直通模式跳过开局 planner：直接生成高优先级意图并标记首条消息已受理，毫秒唤醒 worker。
          await addIntent(service.pctx, {
            projectId: created.project.id,
            question: goal,
            successCriteria: deliverables,
            priority: 10,
            actor: typeof body.actor === "string" ? body.actor : "user",
          });
          await store.runSerial((db) => {
            db.prepare("UPDATE messages SET status = 'handled' WHERE project_id = ? AND direction = 'user' AND status = 'received'")
              .run(created.project.id);
          });
          service.scheduler?.kick?.("direct_create", { projectId: created.project.id, roles: ["worker"] });
        }
      }
      return {
        status: created.idempotent ? 200 : 201,
        body: { project: created.project, requirement: created.requirement ?? null, idempotent: created.idempotent === true },
      };
    }
    if (method === "PATCH" && parts[0] === "projects" && parts[2] === "mode" && parts.length === 3) {
      const projectId = parts[1];
      const executionMode = body.execution_mode === "direct" ? "direct" : body.execution_mode === "campaign" ? "campaign" : null;
      if (!executionMode) throw apiError("BAD_REQUEST", "execution_mode 必须是 direct 或 campaign");
      const autoExpand = body.auto_expand !== undefined ? Boolean(body.auto_expand) : executionMode === "campaign";
      const store = await service.ready;
      const existing = await store.runSerial((db) => db.prepare("SELECT id FROM projects WHERE id = ?").get(projectId));
      if (!existing) throw apiError("NOT_FOUND", `项目不存在：${projectId}`);
      const updated = await store.runSerial((db) => {
        db.prepare("UPDATE projects SET execution_mode = ?, auto_expand = ? WHERE id = ?")
          .run(executionMode, autoExpand ? 1 : 0, projectId);
        return db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId);
      });
      if (executionMode === "campaign") {
        service.scheduler?.kick?.("mode_upgrade", { projectId, roles: ["planner"] });
      }
      return { status: 200, body: { project: { ...updated } } };
    }
    if (method === "GET" && parts[0] === "projects" && parts.length === 1) {
      return {
        status: 200,
        body: {
          projects: await listProjects(service, { archived: query.get("archived") === "1" }),
          archived_view: query.get("archived") === "1",
        },
      };
    }
    if (method === "GET" && parts[0] === "projects" && parts.length === 2) {
      const store = await service.ready;
      const row = await store.runSerial((db) => db
        .prepare(`SELECT p.*, (SELECT revision FROM scope_revisions s WHERE s.project_id = p.id ORDER BY revision DESC LIMIT 1) AS scope_revision
                    FROM projects p WHERE p.id = ?`).get(parts[1]));
      if (!row) throw apiError("NOT_FOUND", `项目不存在：${parts[1]}`);
      const requirement = await store.runSerial((db) => db
        .prepare(`SELECT * FROM requirement_versions WHERE project_id = ? ORDER BY version DESC LIMIT 1`)
        .get(parts[1]) ?? null);
      return {
        status: 200,
        body: {
          project: { ...row, requirement_version_id: requirement?.id ?? null },
          requirement,
        },
      };
    }
    if (method === "PATCH" && parts[0] === "projects" && parts.length === 2) {
      const name = typeof body.name === "string" ? body.name : "";
      const renamed = await service.domain.renameProject({ projectId: parts[1], actor: "user", name });
      return { status: 200, body: { project: renamed.project, idempotent: renamed.idempotent === true } };
    }
    if (method === "PATCH" && parts[0] === "projects" && parts[2] === "policy" && parts.length === 3) {
      const results = {};
      if (body.maxActiveAttempts !== undefined) {
        results.limits = await setProjectExecutionLimits(service.pctx, {
          projectId: parts[1],
          actor: "user",
          maxActiveAttempts: body.maxActiveAttempts,
        });
      }
      if (body.scopeEnforcement !== undefined) {
        results.scope = await setProjectScopeEnforcement(service.pctx, {
          projectId: parts[1],
          actor: "user",
          enabled: body.scopeEnforcement,
        });
      }
      const updated = results.limits ?? results.scope;
      if (!updated) throw apiError("BAD_REQUEST", "policy 修订需要 maxActiveAttempts 或 scopeEnforcement");
      return { status: 200, body: { ...updated, ...results } };
    }
    if (method === "GET" && parts[0] === "vulnerabilities" && parts[2] === "lineage" && parts.length === 3) {
      // 漏洞的「到达链」：这个洞是怎么一步步被发现出来的。
      //
      // 默认 mode=path —— 只取「最短那条链」（从某个无入边的根节点一路到该漏洞）。
      // 全量祖先集在核心漏洞上会爆炸：实测 V-0017 有 61 条派生意图 + 29 条观察
      // 反向可达，91 个节点 142 条边，铺在一张详情页画布里完全读不了。
      // 用户要看的是「发现路径」，不是「所有相关记录」。
      // mode=full 保留全量祖先子图，供需要总览时显式请求。
      const projectId = query.get("project");
      const vulnId = parts[1];
      const mode = query.get("mode") === "full" ? "full" : "path";
      const store = await service.ready;
      const body = await store.runSerial((db) => {
        const exists = db.prepare("SELECT id FROM vulnerabilities WHERE project_id = ? AND id = ?").get(projectId, vulnId);
        if (!exists) throw apiError("NOT_FOUND", `漏洞不存在：${vulnId}`);

        const { edges: causalEdges, parentsOf } = buildCausalGraph(db, projectId);

        // 计算全量反向可达祖先集（用于 total_ancestors 与 mode=full）
        const allAncestors = new Set([vulnId]);
        const bfsQueue = [vulnId];
        for (let i = 0; i < bfsQueue.length && allAncestors.size < 200; i += 1) {
          const cur = bfsQueue[i];
          for (const edge of parentsOf.get(cur) ?? []) {
            if (allAncestors.has(edge.from_id)) continue;
            allAncestors.add(edge.from_id);
            bfsQueue.push(edge.from_id);
            if (allAncestors.size >= 200) break;
          }
        }
        const totalAncestors = allAncestors.size - 1;

        let idSet;
        let selectedEdges;
        if (mode === "path") {
          const chain = extractLongestCausalPath(vulnId, parentsOf, { maxDepth: 10 });
          idSet = new Set(chain);
          const chainPairs = new Set();
          for (let i = 0; i + 1 < chain.length; i += 1) {
            chainPairs.add(`${chain[i]}|${chain[i + 1]}`);
          }
          selectedEdges = causalEdges.filter((e) => chainPairs.has(`${e.from_id}|${e.to_id}`));
        } else {
          idSet = new Set([...allAncestors].slice(0, 81));
          selectedEdges = causalEdges.filter((e) => idSet.has(e.from_id) && idSet.has(e.to_id));
        }

        const ancestors = [...idSet];
        const marks = ancestors.map(() => "?").join(",") || "''";
        const intents = ancestors.length ? db.prepare(
          `SELECT id, question, status, kind, priority, created_seq FROM intents
            WHERE project_id = ? AND id IN (${marks})`,
        ).all(projectId, ...ancestors) : [];
        const observations = ancestors.length ? db.prepare(
          `SELECT id, statement, capture_id, created_at, created_seq FROM observations
            WHERE project_id = ? AND id IN (${marks})`,
        ).all(projectId, ...ancestors) : [];
        const vulnerabilities = ancestors.length ? db.prepare(
          `SELECT id, category, status, review, severity, location, impact, asset_id, created_seq FROM vulnerabilities
            WHERE project_id = ? AND id IN (${marks})`,
        ).all(projectId, ...ancestors) : [];
        return {
          project_id: projectId,
          vulnerability_id: vulnId,
          mode,
          total_ancestors: totalAncestors,
          nodes: [
            ...intents.map((row) => ({ id: row.id, kind: "intent", label: row.question, status: row.status, meta: { kind: row.kind, priority: row.priority } })),
            ...observations.map((row) => ({ id: row.id, kind: "observation", label: row.statement, status: "observed", meta: { capture: row.capture_id, at: row.created_at } })),
            ...vulnerabilities.map((row) => ({ id: row.id, kind: "vulnerability", label: row.category || row.location, status: row.status, meta: { review: row.review, severity: row.severity, location: row.location, impact: row.impact, asset: row.asset_id } })),
          ],
          edges: selectedEdges.map((row) => ({ from: row.from_id, to: row.to_id, type: row.relation_type })),
          truncated: mode === "full" && allAncestors.size > 81,
        };
      });
      return { status: 200, body };
    }
    if (method === "GET" && parts[0] === "vulnerabilities" && parts[2] === "report" && parts.length === 3) {
      // 漏洞详细报告（Markdown 全文，report_revisions 的最新版）。
      // 报告本来就随 reporter 落库，但结果页从未读过它——用户只看得到卡面摘要，
      // 看不到完整复现步骤与证据链。这里补一个只读端点。
      const projectId = query.get("project");
      const store = await service.ready;
      const row = await store.runSerial((db) => db
        .prepare(`SELECT id, version, content_ref, created_at, created_by FROM report_revisions
                   WHERE project_id = ? AND report_kind = 'vulnerability' AND subject_id = ?
                   ORDER BY CAST(version AS INTEGER) DESC LIMIT 1`)
        .get(projectId, parts[1]));
      if (!row) return { status: 200, body: { vulnerability_id: parts[1], report: null } };
      return {
        status: 200,
        body: {
          vulnerability_id: parts[1],
          report_id: row.id,
          version: row.version,
          created_at: row.created_at,
          created_by: row.created_by,
          report: row.content_ref,
        },
      };
    }
    if (method === "GET" && parts[0] === "vulnerabilities" && parts[2] === "captures" && parts.length === 3) {
      // 漏洞关联的原始抓包清单：汇总直接证据、关联观察的 capture_id、观察正文中提到的 CAP 编号，
      // 以及同一执行 attempt 产出的抓包，方便前端一键跳转查看原始请求与响应体。
      const projectId = query.get("project");
      const vulnId = parts[1];
      if (!projectId) throw apiError("BAD_REQUEST", "缺少 project 参数");
      const store = await service.ready;
      const captures = await store.runSerial((db) => {
        const exists = db.prepare("SELECT id FROM vulnerabilities WHERE project_id = ? AND id = ?").get(projectId, vulnId);
        if (!exists) throw apiError("NOT_FOUND", `漏洞不存在：${vulnId}`);

        const capIds = new Set();
        // 1. 直接挂在 evidence_memberships 里的 capture
        const directCaps = db.prepare(
          `SELECT member_id FROM evidence_memberships
            WHERE project_id = ? AND subject_id = ? AND status = 'active'
              AND member_kind IN ('capture','captures')`,
        ).all(projectId, vulnId);
        for (const r of directCaps) capIds.add(r.member_id);

        // 2. 关联观察的 capture_id + 正文里引用的 CAP 编号
        const obsRows = db.prepare(
          `SELECT o.id, o.capture_id, o.statement, o.created_seq
             FROM evidence_memberships em
             JOIN observations o ON o.project_id = em.project_id AND o.id = em.member_id
            WHERE em.project_id = ? AND em.subject_id = ? AND em.status = 'active'`,
        ).all(projectId, vulnId);
        const capPattern = /\bCAP-(?:PRJ-\d+-)?\d+\b/gi;
        for (const obs of obsRows) {
          if (obs.capture_id) capIds.add(obs.capture_id);
          const matches = String(obs.statement ?? "").match(capPattern) ?? [];
          for (const m of matches) {
            const upper = m.toUpperCase();
            capIds.add(upper);
            if (!upper.startsWith(`CAP-${projectId}-`)) {
              const num = upper.replace(/^CAP-/, "");
              if (/^\d+$/.test(num)) capIds.add(`CAP-${projectId}-${num}`);
            }
          }
        }

        // 3. 若仍不足，补齐提交这些观察的同一 attempt 下的最近抓包
        if (capIds.size === 0 && obsRows.length > 0) {
          const seqs = obsRows.map((o) => o.created_seq);
          const marks = seqs.map(() => "?").join(",");
          const attemptRows = db.prepare(
            `SELECT DISTINCT attempt_id FROM submissions
              WHERE project_id = ? AND attempt_id IS NOT NULL AND commit_seq IN (${marks})`,
          ).all(projectId, ...seqs);
          for (const a of attemptRows) {
            const attCaps = db.prepare(
              `SELECT id FROM captures WHERE project_id = ? AND attempt_id = ?
                ORDER BY created_seq DESC LIMIT 15`,
            ).all(projectId, a.attempt_id);
            for (const c of attCaps) capIds.add(c.id);
          }
        }

        if (capIds.size === 0) return [];
        const idList = [...capIds].slice(0, 40);
        const marks = idList.map(() => "?").join(",");
        return db.prepare(
          `SELECT c.id, c.method, c.request_url_exact AS url, c.observed_at,
                  c.request_ref, c.response_headers_ref, c.response_body_blob,
                  b.byte_size AS response_bytes, b.sha256 AS response_sha256
             FROM captures c
             LEFT JOIN blobs b ON b.project_id = c.project_id AND b.id = c.response_body_blob
            WHERE c.project_id = ? AND c.id IN (${marks})
            ORDER BY c.created_seq DESC`,
        ).all(projectId, ...idList).map((row) => ({
          id: row.id,
          method: row.method || "GET",
          url: row.url || "",
          observed_at: row.observed_at,
          response_bytes: Number(row.response_bytes ?? 0),
          response_sha256: row.response_sha256 ?? null,
          has_body: Boolean(row.response_body_blob),
          has_headers: Boolean(row.response_headers_ref),
        }));
      });
      return { status: 200, body: { vulnerability_id: vulnId, project_id: projectId, captures } };
    }
    if (method === "GET" && parts[0] === "captures" && parts[2] === "raw" && parts.length === 3) {
      // 原始 HTTP 请求与响应体查看器（受 max_bytes 保护，避免超大二进制响应拖垮前端）。
      const projectId = query.get("project");
      const rawId = parts[1];
      if (!projectId) throw apiError("BAD_REQUEST", "缺少 project 参数");
      const maxBytes = Math.min(512 * 1024, Math.max(4096, Number(query.get("max_bytes") ?? 128 * 1024) || 128 * 1024));
      const store = await service.ready;
      const meta = await store.runSerial((db) => {
        const candidates = [rawId];
        if (/^CAP-\d+$/i.test(rawId)) candidates.push(`CAP-${projectId}-${rawId.slice(4)}`);
        const marks = candidates.map(() => "?").join(",");
        const cap = db.prepare(
          `SELECT id, project_id, method, request_url_exact, observed_at,
                  request_ref, response_headers_ref, response_body_blob
             FROM captures WHERE project_id = ? AND id IN (${marks}) LIMIT 1`,
        ).get(projectId, ...candidates);
        if (!cap) throw apiError("NOT_FOUND", `抓包记录不存在：${rawId}`);
        const blobOf = (id) => (id
          ? db.prepare("SELECT id, sha256, byte_size, storage_status FROM blobs WHERE project_id = ? AND id = ?").get(projectId, id)
          : null);
        return {
          cap,
          reqBlob: blobOf(cap.request_ref),
          hdrBlob: blobOf(cap.response_headers_ref),
          bodyBlob: blobOf(cap.response_body_blob),
        };
      });

      const readText = async (blob, capBytes, hintContentType = "") => {
        if (!blob?.sha256) return { text: null, byte_size: 0, truncated: false, sha256: null };
        try {
          const { bytes } = await readBlobBytes(service.pctx, { sha256: blob.sha256, projectId });
          const truncated = bytes.length > capBytes;
          const slice = truncated ? bytes.subarray(0, capBytes) : bytes;
          let charset = "utf-8";
          const ctMatch = /charset\s*=\s*["']?([a-z0-9._-]+)/i.exec(String(hintContentType || ""));
          if (ctMatch) {
            charset = ctMatch[1].toLowerCase();
          } else {
            const headAscii = slice.subarray(0, Math.min(slice.length, 2048)).toString("latin1");
            const metaMatch = /charset\s*=\s*["']?([a-z0-9._-]+)/i.exec(headAscii);
            if (metaMatch) charset = metaMatch[1].toLowerCase();
          }
          if (charset === "gbk" || charset === "gb2312" || charset === "gb_2312-80") charset = "gb18030";
          let text;
          try {
            text = new TextDecoder(charset, { fatal: false }).decode(slice);
          } catch {
            text = slice.toString("utf8");
          }
          return {
            text,
            byte_size: bytes.length,
            truncated,
            sha256: blob.sha256,
            charset,
          };
        } catch (error) {
          return {
            text: null,
            byte_size: Number(blob.byte_size ?? 0),
            truncated: false,
            sha256: blob.sha256,
            error: error?.message ?? String(error),
          };
        }
      };

      const hdrRead = await readText(meta.hdrBlob, 64 * 1024);
      const parsedHdr = hdrRead.text ? safeJson(hdrRead.text, null) : null;
      const respHeaders = parsedHdr?.response?.headers ?? (parsedHdr && !parsedHdr.request ? parsedHdr : null);
      const respContentType = respHeaders && typeof respHeaders === "object"
        ? Object.entries(respHeaders).find(([k]) => k.toLowerCase() === "content-type")?.[1] ?? ""
        : "";
      const reqRead = await readText(meta.reqBlob, 64 * 1024);
      const bodyRead = await readText(meta.bodyBlob, maxBytes, Array.isArray(respContentType) ? respContentType.join("; ") : String(respContentType));

      return {
        status: 200,
        body: {
          capture: {
            id: meta.cap.id,
            method: parsedHdr?.request?.method || meta.cap.method || "GET",
            url: parsedHdr?.request?.url || meta.cap.request_url_exact || "",
            observed_at: meta.cap.observed_at,
          },
          request: {
            method: parsedHdr?.request?.method || meta.cap.method || "GET",
            url: parsedHdr?.request?.url || meta.cap.request_url_exact || "",
            headers: parsedHdr?.request?.headers ?? null,
            body: reqRead.text ?? parsedHdr?.request?.body ?? null,
            truncated: reqRead.truncated,
          },
          response: {
            status: parsedHdr?.response?.status ?? parsedHdr?.status ?? null,
            headers: parsedHdr?.response?.headers ?? (parsedHdr && !parsedHdr.request ? parsedHdr : null),
            raw_headers_text: parsedHdr === null ? hdrRead.text : null,
            body: bodyRead.text,
            byte_size: bodyRead.byte_size,
            truncated: bodyRead.truncated,
            sha256: bodyRead.sha256,
            error: bodyRead.error ?? null,
          },
        },
      };
    }
    if (method === "PATCH" && parts[0] === "vulnerabilities" && parts[2] === "review" && parts.length === 3) {
      // 人工复核复位：把 review=pending/disputed 的已确认漏洞明确标为「已复核」。
      // 系统没有复核角色（用户明确不要复核 agent），而新增证据会把 review 打回
      // pending；没有出口就会让漏洞永久停在待复核、从已确认列表消失。
      const nextReview = body.review ?? "clear";
      if (!["clear", "pending", "disputed"].includes(nextReview)) {
        throw apiError("BAD_REQUEST", "review 只能是 clear / pending / disputed");
      }
      const reviewed = await setVulnerabilityReview(service.pctx, {
        projectId: body.project ?? query.get("project"),
        vulnerabilityId: parts[1],
        review: nextReview,
        actor: "user",
        note: typeof body.note === "string" ? body.note : "",
      });
      return { status: 200, body: reviewed };
    }
    if (method === "PATCH" && parts[0] === "vulnerabilities" && parts[2] === "lifecycle" && parts.length === 3) {
      // 处置状态：待处理 / 处理中 / 已确认 / 已处理 / 已修复 / 误报 / 忽略 / 重复 / 风险接受。
      // 与 /review 分开：复核回答「结论是否还站得住」，处置回答「打算怎么收场」。
      const nextLifecycle = typeof body.lifecycle === "string" ? body.lifecycle : "";
      if (!LIFECYCLE_VALUES.includes(nextLifecycle)) {
        throw apiError("BAD_REQUEST", `lifecycle 只能是 ${LIFECYCLE_VALUES.join(" / ")}`);
      }
      const updated = await setVulnerabilityLifecycle(service.pctx, {
        projectId: body.project ?? query.get("project"),
        vulnerabilityId: parts[1],
        lifecycle: nextLifecycle,
        actor: "user",
        note: typeof body.note === "string" ? body.note : "",
      });
      return { status: 200, body: updated };
    }
    if (method === "GET" && parts[0] === "role-prompts" && parts.length === 1) {
      const prompts = [];
      for (const role of ROLE_PROMPT_ROLES) {
        const current = await getCurrentRolePrompt(service.pctx, role);
        prompts.push({ role, current, fallback_in_code: service.resolveRolePrompt(role) === null });
      }
      return { status: 200, body: { prompts } };
    }
    if (method === "GET" && parts[0] === "role-prompts" && parts.length === 2) {
      const role = parts[1];
      const current = await getCurrentRolePrompt(service.pctx, role);
      const versions = await listRolePromptVersions(service.pctx, role);
      return { status: 200, body: { role, current, versions } };
    }
    if (method === "PUT" && parts[0] === "role-prompts" && parts.length === 2) {
      const saved = await service.updateRolePrompt({
        role: parts[1],
        content: typeof body.content === "string" ? body.content : "",
        note: typeof body.note === "string" ? body.note : null,
        actor: typeof body.actor === "string" ? body.actor : "user",
      });
      return { status: 200, body: { role: parts[1], current: saved } };
    }
    if (method === "POST" && parts[0] === "role-prompts" && parts.length === 3 && parts[2] === "reset") {
      const saved = await service.resetRolePrompt({
        role: parts[1],
        actor: typeof body.actor === "string" ? body.actor : "user",
      });
      return { status: 200, body: { role: parts[1], current: saved } };
    }
    if (method === "GET" && parts[0] === "projects" && parts[2] === "graph" && parts.length === 3) {
      // 探索导图数据：统一因果方向（旧 → 新），默认展示通向已确认漏洞的「攻击链主干」（scope=attack_chains），
      // 也可切 scope=all 查看近期全量探索图。
      const projectId = parts[1];
      const requestedScope = query.get("scope") === "all" ? "all" : "attack_chains";
      const limit = Math.min(600, Math.max(50, Number(query.get("limit") ?? 300) || 300));
      const store = await service.ready;
      const body = await store.runSerial((db) => {
        const { edges: causalEdges, parentsOf } = buildCausalGraph(db, projectId);
        const sevRank = { critical: 4, high: 3, medium: 2, low: 1 };
        const allVulns = db.prepare(
          `SELECT id, category, status, review, severity, location, impact, asset_id, created_seq
             FROM vulnerabilities WHERE project_id = ? ORDER BY created_seq DESC LIMIT 200`,
        ).all(projectId);
        const confirmedVulns = allVulns
          .filter((v) => v.status === "confirmed")
          .sort((a, b) => (sevRank[b.severity] ?? 0) - (sevRank[a.severity] ?? 0) || b.created_seq - a.created_seq);
        const seedVulns = confirmedVulns.length > 0 ? confirmedVulns : allVulns;
        const effectiveScope = requestedScope === "attack_chains" && seedVulns.length > 0 ? "attack_chains" : "all";

        if (effectiveScope === "attack_chains") {
          const keepIds = new Set();
          const keepEdgePairs = new Set();
          const maxNodes = 120;
          let truncated = false;
          for (const vuln of seedVulns) {
            if (keepIds.size >= maxNodes) { truncated = true; break; }
            const chain = extractLongestCausalPath(vuln.id, parentsOf, { maxDepth: 8 });
            for (const id of chain) keepIds.add(id);
            for (let i = 0; i + 1 < chain.length; i += 1) {
              keepEdgePairs.add(`${chain[i]}|${chain[i + 1]}`);
            }
          }
          const ids = [...keepIds];
          const marks = ids.map(() => "?").join(",") || "''";
          const intents = ids.length ? db.prepare(
            `SELECT id, question, status, kind, priority, target_asset_ids, created_seq
               FROM intents WHERE project_id = ? AND id IN (${marks})`,
          ).all(projectId, ...ids) : [];
          const observations = ids.length ? db.prepare(
            `SELECT id, statement, capture_id, created_at, created_seq
               FROM observations WHERE project_id = ? AND id IN (${marks})`,
          ).all(projectId, ...ids) : [];
          const vulnerabilities = ids.length ? db.prepare(
            `SELECT id, category, status, review, severity, location, impact, asset_id, created_seq
               FROM vulnerabilities WHERE project_id = ? AND id IN (${marks})`,
          ).all(projectId, ...ids) : [];
          const edges = causalEdges.filter((row) => keepEdgePairs.has(`${row.from_id}|${row.to_id}`));
          return {
            project_id: projectId,
            scope: "attack_chains",
            total_vulnerabilities: seedVulns.length,
            nodes: [
              ...intents.map((row) => ({ id: row.id, kind: "intent", label: row.question, status: row.status, meta: { kind: row.kind, priority: row.priority, assets: safeJson(row.target_asset_ids, []) } })),
              ...observations.map((row) => ({ id: row.id, kind: "observation", label: row.statement, status: "observed", meta: { capture: row.capture_id, at: row.created_at } })),
              ...vulnerabilities.map((row) => ({ id: row.id, kind: "vulnerability", label: row.category || row.location, status: row.status, meta: { review: row.review, severity: row.severity, location: row.location, impact: row.impact, asset: row.asset_id } })),
            ],
            edges: edges.map((row) => ({ from: row.from_id, to: row.to_id, type: row.relation_type })),
            truncated,
          };
        }

        const intents = db.prepare(
          `SELECT id, question, status, kind, priority, target_asset_ids, basis_refs,
                  prerequisite_refs, created_seq
             FROM intents WHERE project_id = ? ORDER BY created_seq DESC LIMIT ?`,
        ).all(projectId, limit);
        const observations = db.prepare(
          `SELECT id, statement, capture_id, created_at, created_seq
             FROM observations WHERE project_id = ? ORDER BY created_seq DESC LIMIT ?`,
        ).all(projectId, limit);
        const ids = new Set([...intents, ...observations, ...allVulns].map((row) => row.id));
        const edges = causalEdges.filter((row) => ids.has(row.from_id) && ids.has(row.to_id));
        return {
          project_id: projectId,
          scope: "all",
          total_vulnerabilities: seedVulns.length,
          nodes: [
            ...intents.map((row) => ({ id: row.id, kind: "intent", label: row.question, status: row.status, meta: { kind: row.kind, priority: row.priority, assets: safeJson(row.target_asset_ids, []) } })),
            ...observations.map((row) => ({ id: row.id, kind: "observation", label: row.statement, status: "observed", meta: { capture: row.capture_id, at: row.created_at } })),
            ...allVulns.map((row) => ({ id: row.id, kind: "vulnerability", label: row.category || row.location, status: row.status, meta: { review: row.review, severity: row.severity, location: row.location, impact: row.impact, asset: row.asset_id } })),
          ],
          edges: edges.map((row) => ({ from: row.from_id, to: row.to_id, type: row.relation_type })),
          truncated: intents.length >= limit || observations.length >= limit,
        };
      });
      return { status: 200, body };
    }
    if (method === "GET" && parts[0] === "projects" && parts[2] === "pulse" && parts.length === 3) {
      // 实时脉搏（进度条用）：最近窗口内的采集速率、活跃执行与最近产出时间。
      const projectId = parts[1];
      const windowMin = Math.min(60, Math.max(1, Number(query.get("window") ?? 5) || 5));
      const since = new Date(Date.now() - windowMin * 60_000).toISOString();
      const store = await service.ready;
      const stats = await store.runSerial((db) => {
        const captures = db.prepare(
          `SELECT COUNT(*) AS c FROM captures WHERE project_id = ? AND observed_at >= ?`,
        ).get(projectId, since).c;
        const observations = db.prepare(
          `SELECT COUNT(*) AS c FROM observations WHERE project_id = ? AND created_at >= ?`,
        ).get(projectId, since).c;
        const active = db.prepare(
          `SELECT COUNT(*) AS c FROM attempts WHERE project_id = ? AND status IN ('leased','running')`,
        ).get(projectId).c;
        const running = db.prepare(
          `SELECT role FROM agent_runs WHERE project_id = ? AND status = 'running'`,
        ).all(projectId).map((row) => row.role);
        const last = db.prepare(
          `SELECT MAX(occurred_at) AS at FROM feed_entries WHERE project_id = ?`,
        ).get(projectId)?.at ?? null;
        const lastCapture = db.prepare(
          `SELECT MAX(observed_at) AS at FROM captures WHERE project_id = ?`,
        ).get(projectId)?.at ?? null;
        const latestUserMessage = db.prepare(
          `SELECT id, content, status, created_at FROM messages
            WHERE project_id = ? AND direction = 'user'
            ORDER BY created_seq DESC LIMIT 1`,
        ).get(projectId) ?? null;
        const sinceMessage = latestUserMessage
          ? db.prepare(
              `SELECT COUNT(*) AS c FROM observations WHERE project_id = ? AND created_at >= ?`,
            ).get(projectId, latestUserMessage.created_at).c
          : 0;
        return { captures, observations, active, running, last, lastCapture, latest_user_message: latestUserMessage, observations_since_message: sinceMessage };
      });
      return { status: 200, body: { window_minutes: windowMin, since, ...stats } };
    }
    if (method === "GET" && parts[0] === "projects" && parts[2] === "roles" && parts.length === 3) {
      // 六角色运行快照（工作台拓扑用）：单次事务完成各角色最新态与总计数，避免全表拉取与双重扫描。
      const projectId = parts[1];
      const store = await service.ready;
      const roles = ["main", "goals", "planner", "worker", "verifier", "reporter"];
      const { rows, counts } = await store.runSerial((db) => {
        const latestRows = db
          .prepare(`SELECT role, status, started_at, ended_at, work_ref
                      FROM (
                        SELECT role, status, started_at, ended_at, work_ref,
                               ROW_NUMBER() OVER (
                                 PARTITION BY role, CASE WHEN status = 'running' THEN 0 ELSE 1 END
                                 ORDER BY COALESCE(started_at, created_at) DESC
                               ) AS rn
                          FROM agent_runs
                         WHERE project_id = ?
                           AND role IN ('main','goals','planner','worker','verifier','reporter')
                      )
                     WHERE rn = 1`)
          .all(projectId);
        const countRows = db
          .prepare(`SELECT role, COUNT(*) AS total FROM agent_runs WHERE project_id = ? GROUP BY role`)
          .all(projectId);
        return { rows: latestRows, counts: countRows };
      });
      const latest = new Map();
      for (const row of rows) {
        if (row.status === "running") { latest.set(row.role, row); continue; }
        if (!latest.has(row.role)) latest.set(row.role, row);
      }
      const totals = new Map(counts.map((row) => [row.role, row.total]));
      return {
        status: 200,
        body: {
          roles: roles.map((role) => {
            const row = latest.get(role);
            return {
              role,
              status: row?.status ?? 'idle',
              work_ref: row?.work_ref ?? null,
              started_at: row?.started_at ?? null,
              ended_at: row?.ended_at ?? null,
              runs: totals.get(role) ?? 0,
            };
          }),
        },
      };
    }
    if (method === "GET" && parts[0] === "projects" && parts[2] === "workers" && parts.length === 3) {
      const projectId = parts[1];
      const store = await service.ready;
      const project = await store.runSerial((db) => db
        .prepare("SELECT id FROM projects WHERE id = ?").get(projectId));
      if (!project) throw apiError("NOT_FOUND", `项目不存在：${projectId}`);
      const workers = await store.runSerial((db) => {
        const rows = db.prepare(
          `SELECT worker_id,
                  COUNT(*) AS attempts,
                  SUM(CASE WHEN status IN ('leased','running') THEN 1 ELSE 0 END) AS active,
                  MAX(created_at) AS last_at
             FROM attempts WHERE project_id = ?
            GROUP BY worker_id ORDER BY last_at DESC`,
        ).all(projectId);
        return rows.map((row) => {
          const latest = db.prepare(
            `SELECT a.status, a.intent_id, i.question
               FROM attempts a LEFT JOIN intents i ON i.id = a.intent_id AND i.project_id = a.project_id
              WHERE a.project_id = ? AND a.worker_id = ?
              ORDER BY a.created_seq DESC LIMIT 1`,
          ).get(projectId, row.worker_id);
          return {
            id: row.worker_id,
            attempts: row.attempts,
            active: row.active,
            last_status: latest?.status ?? null,
            last_intent: latest?.intent_id ?? null,
            last_task: latest?.question ?? null,
            last_at: row.last_at,
          };
        });
      });
      return { status: 200, body: { workers } };
    }
    if (method === "PATCH" && parts[0] === "projects" && parts[2] === "lifecycle" && parts.length === 3) {
      const projectId = parts[1];
      const store = await service.ready;
      const row = await store.runSerial((db) => db
        .prepare("SELECT id, status, archived_at FROM projects WHERE id = ?").get(projectId));
      if (!row) throw apiError("NOT_FOUND", `项目不存在：${projectId}`);
      const action = typeof body.action === "string" ? body.action : "";
      const actor = typeof body.actor === "string" ? body.actor : "user";
      let cancelled = 0;
      if (action === "archive") {
        if (row.archived_at) return { status: 200, body: { project: row, cancelled_runs: 0, idempotent: true } };
        if (row.status !== "stopped") {
          await service.domain.updateProjectLifecycle({ projectId, actor, action: "stop" });
        }
        cancelled = await cancelProjectRuns(service, projectId);
        await service.domain.archiveProject({ projectId, actor });
      } else if (action === "unarchive") {
        await service.domain.unarchiveProject({ projectId, actor });
      } else {
        await service.domain.updateProjectLifecycle({
          projectId,
          actor,
          action,
          expectedStateVersion: body.expectedStateVersion,
        });
        if (action === "stop") cancelled = await cancelProjectRuns(service, projectId);
      }
      const fresh = await store.runSerial((db) => db
        .prepare("SELECT * FROM projects WHERE id = ?").get(projectId));
      return { status: 200, body: { project: { ...fresh }, cancelled_runs: cancelled, action } };
    }
    if (method === "DELETE" && parts[0] === "projects" && parts.length === 2) {
      if (query.get("confirm") !== "delete") {
        throw apiError("BAD_REQUEST", "删除项目必须显式确认：DELETE /projects/{id}?confirm=delete");
      }
      const store = await service.ready;
      const projectId = parts[1];
      const row = await store.runSerial((db) => db
        .prepare("SELECT id, name, status FROM projects WHERE id = ?").get(projectId));
      if (!row) throw apiError("NOT_FOUND", `项目不存在：${projectId}`);
      // 运行中的项目先停止并取消执行，确认收尾后再删库；文件清理失败可单独重试。
      if (row.status !== "stopped") {
        await service.domain.updateProjectLifecycle({ projectId, actor: "user", action: "stop" });
      }
      const cancelled = await cancelProjectRuns(service, projectId);
      const result = await service.domain.deleteProject({ projectId, actor: "user" });
      return {
        status: 200,
        body: {
          ...result,
          cancelled_runs: cancelled,
          retry_files: result.files_removed ? null : `POST /api/exploration/projects/${projectId}/purge-files`,
        },
      };
    }
    if (method === "POST" && parts[0] === "projects" && parts[2] === "purge-files" && parts.length === 3) {
      return { status: 200, body: await service.domain.purgeProjectFiles({ projectId: parts[1] }) };
    }
    if (method === "GET" && parts[0] === "projects" && parts[2] === "requirements" && parts.length === 3) {
      return {
        status: 200,
        body: { requirements: await service.domain.listRequirementVersions({ projectId: parts[1] }) },
      };
    }
    if (method === "POST" && parts[0] === "projects" && parts[2] === "requirements" && parts.length === 3) {
      const goal = typeof body.goal === "string" ? body.goal.trim() : "";
      const scope = typeof body.scope === "string" ? body.scope.trim() : "";
      const deliverables = typeof body.deliverables === "string" ? body.deliverables.trim() : "";
      if (!goal || !scope || !deliverables) {
        throw apiError("BAD_REQUEST", "需求修订要求目标、范围与约束、交付与验收三项齐全（v1.2 建项标准）");
      }
      const created = await service.domain.createRequirementVersion({
        projectId: parts[1],
        actor: typeof body.actor === "string" ? body.actor : "user",
        goal,
        scope,
        deliverables,
        note: typeof body.note === "string" ? body.note : "需求修订",
      });
      return { status: 201, body: created };
    }
    if (method === "GET" && parts[0] === "projects" && parts[2] === "scope" && parts.length === 3) {
      return { status: 200, body: await service.domain.getProjectScope(parts[1]) };
    }
    if (method === "POST" && parts[0] === "projects" && parts[2] === "scope" && parts.length === 3) {
      const created = await service.domain.createScopeRevision({
        projectId: parts[1],
        actor: "user",
        rules: {
          allow: Array.isArray(body.allow) ? body.allow : [],
          deny: Array.isArray(body.deny) ? body.deny : [],
          pending: Array.isArray(body.pending) ? body.pending : [],
        },
        summary: typeof body.summary === "string" ? body.summary : "用户配置授权范围",
      });
      return { status: 201, body: created };
    }
    if (method === "GET" && parts[0] === "projects" && parts[2] === "credentials" && parts.length === 3) {
      return {
        status: 200,
        body: await listCredentials(service.pctx, {
          projectId: parts[1],
          status: query.get("status") || null,
          includeSecret: query.get("include_secret") === "1",
        }),
      };
    }
    if (method === "POST" && parts[0] === "projects" && parts[2] === "credentials" && parts.length === 3) {
      const created = await saveCredential(service.pctx, {
        projectId: parts[1],
        actor: typeof body.actor === "string" && body.actor.trim() ? body.actor.trim() : "user",
        kind: body.kind,
        label: body.label,
        targetOrigin: body.target_origin ?? body.targetOrigin ?? "",
        privilegeLevel: body.privilege_level ?? body.privilegeLevel ?? "user",
        secret: body.secret ?? {},
        sourceRef: body.source_ref ?? body.sourceRef ?? null,
        notes: body.notes ?? "",
        expiresAt: body.expires_at ?? body.expiresAt ?? null,
      });
      return { status: created.updated ? 200 : 201, body: created };
    }
    if (method === "PATCH" && parts[0] === "projects" && parts[2] === "credentials" && parts.length === 4) {
      const updated = await updateCredentialStatus(service.pctx, {
        projectId: parts[1],
        credentialId: parts[3],
        status: body.status,
        notes: body.notes,
      });
      return { status: 200, body: updated };
    }
    if (method === "DELETE" && parts[0] === "projects" && parts[2] === "credentials" && parts.length === 4) {
      const deleted = await deleteCredential(service.pctx, {
        projectId: parts[1],
        credentialId: parts[3],
      });
      return { status: 200, body: deleted };
    }
    if (method === "GET" && parts[0] === "projects" && parts[2] === "asset-tree" && parts.length === 3) {
      return {
        status: 200,
        body: await readAssetTree(service.pctx, {
          projectId: parts[1],
          includeTasks: query.get("tasks") !== "0",
          maxNodes: Number(query.get("max_nodes") ?? 500) || 500,
        }),
      };
    }
    if (method === "GET" && parts[0] === "projects" && parts[2] === "assets" && parts.length === 4) {
      return {
        status: 200,
        body: await readAssetNode(service.pctx, { projectId: parts[1], assetId: parts[3] }),
      };
    }
    if (method === "PATCH" && parts[0] === "projects" && parts[2] === "assets" && parts.length === 4) {
      return {
        status: 200,
        body: await service.domain.updateAsset({
          projectId: parts[1],
          assetId: parts[3],
          parentAssetId: body.parent_asset_id,
          assetType: body.asset_type,
          actor: typeof body.actor === "string" ? body.actor : "user",
        }),
      };
    }
    if (method === "POST" && parts[0] === "projects" && parts[2] === "assets" && parts[3] === "merge" && parts.length === 4) {
      const targetId = typeof body.target_id === "string" ? body.target_id : "";
      const sourceIds = Array.isArray(body.source_ids) ? body.source_ids : [];
      return {
        status: 200,
        body: await service.domain.mergeAssets({
          projectId: parts[1],
          targetId,
          sourceIds,
          actor: typeof body.actor === "string" ? body.actor : "user",
        }),
      };
    }
    if (method === "GET" && parts[0] === "projects" && parts[2] === "results" && parts.length === 3) {
      const projectId = parts[1];
      const store = await service.ready;
      const project = await store.runSerial((db) => db
        .prepare("SELECT id, name, status, archived_at, created_at FROM projects WHERE id = ?").get(projectId));
      if (!project) throw apiError("NOT_FOUND", `项目不存在：${projectId}`);
      const review = query.get("review") || "clear";
      if (!["clear", "attention"].includes(review)) throw apiError("BAD_REQUEST", "无效的复核筛选");
      // 处置状态筛选：默认不过滤（全部），也支持 lifecycle=<档位> 与 lifecycle=open（未收场）。
      const lifecycleParam = query.get("lifecycle");
      let lifecycles;
      if (lifecycleParam && lifecycleParam !== "all") {
        if (lifecycleParam === "open") {
          // 「未收场」= 还没被标成已修复/误报/忽略/重复/风险接受
          lifecycles = ["pending", "in_progress", "confirmed", "resolved"];
        } else {
          const asked = lifecycleParam.split(",").filter(Boolean);
          const invalid = asked.filter((value) => !LIFECYCLE_VALUES.includes(value));
          if (invalid.length > 0) throw apiError("BAD_REQUEST", `无效的处置状态：${invalid.join(",")}`);
          lifecycles = asked;
        }
      }
      // ARTEX 语义：上报即确认、无独立复核。review 字段可能被遗留验证系统
      // 改成 pending，因此默认视图（review=clear）不应过滤——confirmed 一律展示。
      const vulnerabilities = await listVulnerabilities(service.pctx, {
        projectId,
        statuses: ["confirmed"],
        reviews: review === "attention" ? ["pending", "disputed"] : undefined,
        ...(lifecycles ? { lifecycles } : {}),
        limit: 50,
        cursor: query.get("vulnerability_cursor") || undefined,
      });
      const result = await store.runSerial((db) => {
        const intents = db.prepare(
          `SELECT id, question, status, priority, updated_seq FROM intents
            WHERE project_id = ? ORDER BY created_seq DESC LIMIT 200`,
        ).all(projectId);
        const observations = db.prepare(
          `SELECT id, statement, capture_id, created_at FROM observations
            WHERE project_id = ? ORDER BY created_seq DESC LIMIT 200`,
        ).all(projectId);
        const captures = db.prepare(
          `SELECT id, method, request_url_exact, observed_at, integrity_status FROM captures
            WHERE project_id = ? ORDER BY created_seq DESC LIMIT 200`,
        ).all(projectId);
        const extractions = db.prepare(
          `SELECT id, extractor_name, item_count, status, created_at FROM extraction_batches
            WHERE project_id = ? ORDER BY created_seq DESC LIMIT 200`,
        ).all(projectId);
        const assets = db.prepare(
          `SELECT id, asset_type, canonical_key, original_input, parent_asset_id, merged_into, created_at FROM assets
            WHERE project_id = ? AND merged_into IS NULL ORDER BY created_seq LIMIT 500`,
        ).all(projectId);
        const verifications = db.prepare(
          `SELECT j.id AS job_id, j.status, j.subject_id, j.subject_kind,
                  r.outcome, r.applied, r.limitations, r.created_at AS result_at
             FROM verification_jobs j
             LEFT JOIN verification_results r ON r.job_id = j.id AND r.project_id = j.project_id
            WHERE j.project_id = ? ORDER BY j.created_seq DESC LIMIT 200`,
        ).all(projectId);
        const attempts = db.prepare(
          `SELECT id, intent_id, worker_id, status FROM attempts
            WHERE project_id = ? AND status IN ('leased','running','suspended','interrupted')`,
        ).all(projectId);
        return { intents, observations, captures, extractions, assets, verifications, attempts };
      });
      const openStatuses = new Set(["proposed", "queued", "running", "blocked", "awaiting_review", "deferred"]);
      const openItems = result.intents.filter((row) => openStatuses.has(row.status));
      const activeAttempts = result.attempts.filter((row) => row.status === "leased" || row.status === "running").length;
      const stalledAttempts = result.attempts.filter((row) => row.status !== "leased" && row.status !== "running").length;
      // 各处置状态的条数，前端用它渲染筛选标签。
      // 必须与列表用同一套基数条件（status / review），否则会出现
      // 「标签写 26、列表只有 3 条」这种对不上的情况——只有 lifecycle 本身不参与。
      const lifecycleRows = await store.runSerial((db) => {
        const clauses = ["project_id = ?", "status = 'confirmed'"];
        const args = [projectId];
        if (review === "attention") {
          clauses.push("review IN ('pending','disputed')");
        }
        return db
          .prepare(`SELECT lifecycle, COUNT(*) AS c FROM vulnerabilities
                     WHERE ${clauses.join(" AND ")}
                     GROUP BY lifecycle`)
          .all(...args);
      });
      const lifecycleCounts = Object.fromEntries(lifecycleRows.map((row) => [row.lifecycle, row.c]));
      return {
        status: 200,
        body: {
          project,
          generated_at: new Date().toISOString(),
          vulnerabilities: vulnerabilities.vulnerabilities,
          vulnerability_page: {
            total: vulnerabilities.total,
            next_cursor: vulnerabilities.next_cursor,
            has_more: vulnerabilities.has_more,
            review,
            lifecycle_counts: lifecycleCounts,
          },
          summary: {
            intents: result.intents.length,
            open_intents: openItems.length,
            observations: result.observations.length,
            captures: result.captures.length,
            extractions: result.extractions.length,
            assets: result.assets.length,
            verifications: result.verifications.length,
            verified_supported: result.verifications.filter((row) => row.outcome === "supported").length,
            active_attempts: activeAttempts,
            stalled_attempts: stalledAttempts,
          },
          deliverables: {
            observations: result.observations,
            captures: result.captures,
            extractions: result.extractions,
          },
          assets: result.assets,
          verifications: result.verifications,
          open_items: openItems,
        },
      };
    }
    if (method === "GET" && parts[0] === "projects" && parts[2] === "feed") {
      const projectId = parts[1];
      const store = await service.ready;
      const exists = await store.runSerial((db) => db
        .prepare("SELECT id FROM projects WHERE id = ?").get(projectId));
      if (!exists) throw apiError("NOT_FOUND", `项目不存在：${projectId}`);
      const kinds = query.get("kinds");
      return {
        status: 200,
        body: await api.feed(projectId, {
          after: Number(query.get("after") ?? 0) || 0,
          limit: Number(query.get("limit") ?? 50) || 50,
          kinds: kinds ? kinds.split(",").filter(Boolean) : null,
          role: query.get("role") ?? null,
          actor: query.get("actor") ?? null,
          since: query.get("since") ?? null,
          until: query.get("until") ?? null,
          importantOnly: query.get("important") === "1" || query.get("importantOnly") === "true",
          tail: query.get("tail") === "1",
          // 「加载更早」：取 feed_seq < before 的最后一页（配合前端向上翻历史）。
          before: query.get("before") ?? null,
        }),
      };
    }
    if (method === "POST" && parts[0] === "projects" && parts[2] === "messages") {
      const created = await api.sendMessage({
        projectId: parts[1],
        content: typeof body.content === "string" ? body.content : "",
        clientMessageId: typeof body.clientMessageId === "string" ? body.clientMessageId : null,
        userId: typeof body.userId === "string" ? body.userId : "user",
      });
      // 事件驱动：用户消息写入后立刻请求一轮调度，不必等下一个 5s tick。
      service.scheduler?.kick?.("user_message", { projectId: parts[1], roles: ["planner"] });
      return { status: created.deduplicated ? 200 : 201, body: created };
    }
    if (method === "GET" && parts[0] === "projects" && parts[2] === "read") {
      const projectId = parts[1];
      const store = await service.ready;
      const exists = await store.runSerial((db) => db
        .prepare("SELECT id FROM projects WHERE id = ?").get(projectId));
      if (!exists) throw apiError("NOT_FOUND", `项目不存在：${projectId}`);
      const userId = query.get("user") ?? "user";
      return { status: 200, body: await api.readPosition(projectId, { userId }) };
    }
    if (method === "POST" && parts[0] === "projects" && parts[2] === "read") {
      return {
        status: 200,
        body: await api.markRead(parts[1], {
          userId: typeof body.user === "string" ? body.user : "user",
          seq: Number(body.seq ?? 0) || 0,
        }),
      };
    }
    if (method === "GET" && parts[0] === "records" && parts.length === 2) {
      const projectId = query.get("project");
      return { status: 200, body: await service.domain.getRecord({ projectId, id: parts[1] }) };
    }
    if (method === "GET" && parts[0] === "intents" && parts.length === 2) {
      const projectId = query.get("project");
      const store = await service.ready;
      const row = await store.runSerial((db) => db
        .prepare(`SELECT id, question, success_criteria, status, state_version, priority, plan_revision, created_at
                    FROM intents WHERE project_id = ? AND id = ?`).get(projectId, parts[1]));
      if (!row) throw apiError("NOT_FOUND", `意图不存在：${parts[1]}`);
      return { status: 200, body: { intent: { ...row } } };
    }
    if (method === "GET" && parts[0] === "intents" && parts[2] === "chain") {
      // 任务链：交接 → Worker 接收 → 阶段交付 → 复核结果（含每次运行的完整事件流）。
      return {
        status: 200,
        body: await readIntentChain(service, {
          projectId: query.get("project"),
          intentId: parts[1],
          includeEvents: query.get("events") !== "0",
        }),
      };
    }
    if (method === "GET" && parts[0] === "verifications" && parts.length === 2) {
      const projectId = query.get("project");
      const store = await service.ready;
      const job = await store.runSerial((db) => db
        .prepare(`SELECT id, subject_id, subject_kind, policy_id, policy_version, status,
                         evidence_manifest_id, requested_by, created_at
                    FROM verification_jobs WHERE project_id = ? AND id = ?`).get(projectId, parts[1]));
      if (!job) throw apiError("NOT_FOUND", `验证任务不存在：${parts[1]}`);
      const result = await store.runSerial((db) => db
        .prepare(`SELECT outcome, applied, checks, limitations, supporting_refs, opposing_refs,
                         verifier_kind, reviewed_evidence_revision, created_at
                    FROM verification_results WHERE project_id = ? AND job_id = ?`)
        .get(projectId, parts[1]));
      const parsed = result
        ? {
            ...result,
            checks: JSON.parse(result.checks ?? "[]"),
            supporting_refs: JSON.parse(result.supporting_refs ?? "[]"),
            opposing_refs: JSON.parse(result.opposing_refs ?? "[]"),
          }
        : null;
      return { status: 200, body: { job: { ...job }, result: parsed } };
    }
    if (method === "GET" && parts[0] === "settings" && parts.length === 1) {
      return {
        status: 200,
        body: {
          models: await listModelSettings(service.pctx),
          runtime: {
            dataDir: service.dataDir ?? null,
            autoRun: service.scheduler !== undefined,
            llm: service.llmDiagnostics ?? null,
            hasEnsure: typeof service.ensureLlmProvider === "function",
          },
        },
      };
    }
    if (method === "PUT" && parts[0] === "settings" && parts[1] === "models" && parts.length === 3) {
      const role = parts[2];
      const baseUrl = typeof body.baseUrl === "string" ? body.baseUrl.trim() : "";
      const model = typeof body.model === "string" ? body.model.trim() : "";
      if (baseUrl === "" || model === "") throw apiError("BAD_REQUEST", "需要 Base URL 与模型名称");
      const apiKeyRef = `EXPLORATION_${role.toUpperCase()}_API_KEY`;
      if (typeof body.apiKey === "string" && body.apiKey.trim() !== "") {
        const provider = service.credentials?.();
        if (provider === false || provider === undefined) throw apiError("PRECONDITION_INVALID", "宿主未提供凭据存储");
        await provider.set(credentialRef(apiKeyRef), body.apiKey.trim());
      }
      const saved = await saveModelSetting(service.pctx, {
        role,
        providerLabel: typeof body.providerLabel === "string" ? body.providerLabel : null,
        apiType: body.apiType ?? body.api_type,
        baseUrl,
        model,
        apiKeyRef,
        actor: "user",
      });
      return { status: 200, body: { setting: saved } };
    }
    if (method === "POST" && parts[0] === "settings" && parts[1] === "models" && parts[3] === "test" && parts.length === 4) {
      return { status: 200, body: await service.testModelConnection(parts[2]) };
    }
    if (method === "DELETE" && parts[0] === "settings" && parts[1] === "models" && parts[3] === "key" && parts.length === 4) {
      const cleared = await clearModelApiKey(service.pctx, { role: parts[2], actor: "user" });
      const provider = service.credentials();
      if (cleared.previous_api_key_ref && provider !== false) {
        await provider.unset(credentialRef(cleared.previous_api_key_ref));
      }
      return { status: 200, body: { setting: cleared.setting, cleared: Boolean(cleared.previous_api_key_ref) } };
    }
    if (method === "GET" && parts[0] === "settings" && parts[1] === "diagnostics") {
      return { status: 200, body: await collectMetrics(service) };
    }
    if (method === "GET" && parts[0] === "client-module-digest") {
      // 发布证据：返回本包构建产物 client.js 的字节数与 sha256，可与磁盘 shasum 比对，
      // 证明"运行中的服务确实在发这一版前端"，无需浏览器截图。
      const { createHash } = await import("node:crypto");
      const { readFile, stat } = await import("node:fs/promises");
      const file = new URL("../../project-workspace/lib/client.js", import.meta.url);
      const bytes = await readFile(file);
      const info = await stat(file).catch(() => null);
      return {
        status: 200,
        body: {
          file: "packages/exploration/project-workspace/lib/client.js",
          bytes: bytes.byteLength,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          mtime: info?.mtime?.toISOString?.() ?? null,
        },
      };
    }
    if (method === "GET" && parts[0] === "metrics") {
      return { status: 200, body: await collectMetrics(service) };
    }
    if (method === "GET" && parts[0] === "runs" && parts.length === 2) {
      const detail = await service.adapter.inspect(parts[1]);
      const memPartials = service.listStreamPartialMemory?.(parts[1]) ?? [];
      const dbPartials = await listStreamPartials(service.pctx, { runId: parts[1] });
      const mergedPartials = new Map(dbPartials.map((p) => [p.attempt_id, p]));
      for (const p of memPartials) mergedPartials.set(p.attempt_id, p);
      return {
        status: 200,
        body: {
          run: detail.run,
          header: { id: String(detail.header?.id ?? ""), agentPreset: detail.header?.agentPreset ?? null },
          eventCount: detail.eventCount,
          events: detail.events.slice(-200).map((event) => ({ seq: event.seq, type: event.type, data: event.data })),
          // T22：未提交的可见文本（partial）与最后片段边界；内存实时片段优先，为空表示当前无生成中文本。
          partials: [...mergedPartials.values()],
        },
      };
    }
    if (method === "GET" && parts[0] === "runs" && parts[2] === "events") {
      const after = Number(query.get("after") ?? 0) || 0;
      const events = [];
      for await (const event of api.runEvents(parts[1], { after })) {
        events.push(event);
        if (events.length >= 200) break;
      }
      return { status: 200, body: { events, cursor: events.length > 0 ? events[events.length - 1].seq : after } };
    }
    return { status: 404, body: { code: "NOT_FOUND", message: `未知路由：${method} ${pathname}` } };
  } catch (error) {
    return {
      status: statusFor(error),
      body: { code: error?.code ?? "INTERNAL", message: error?.message ?? String(error), extra: error?.extra ?? null },
    };
  }
}

/**
 * 注册到宿主 webServer（存在时）。路由前缀注册一次，内部按请求分发。
 * @returns {() => void} 注销函数
 */
/**
 * T31 —— 运行指标（报告 §19.2）：模型调用按角色、执行状态、工具结果、投影积压、
 * 待办年龄、上下文预算用量、复核结果、provider 健康。
 *
 * 只读聚合；不做费用估算（缺少可靠单价与计量口径时显示为不可计算，§19.2）。
 */
async function collectMetrics(service) {
  const store = await service.ready;
  return store.runSerial((db) => {
    const runsByRole = db.prepare(
      "SELECT role, status, COUNT(*) AS c FROM agent_runs GROUP BY role, status ORDER BY role, status",
    ).all().map((row) => ({ ...row }));
    const toolCalls = db.prepare(
      "SELECT tool_name, status, COUNT(*) AS c FROM tool_calls GROUP BY tool_name, status ORDER BY c DESC LIMIT 50",
    ).all().map((row) => ({ ...row }));
    const projectionLag = db.prepare(
      `SELECT c.partition AS project_id,
              (SELECT COALESCE(MAX(commit_seq),0) FROM outbox o WHERE o.project_id = c.partition) - c.cursor AS lag_events,
              c.cursor
         FROM feed_projection_cursors c WHERE c.consumer_id = 'project_feed'`,
    ).all().map((row) => ({ ...row }));
    const workItems = db.prepare(
      "SELECT role, status, COUNT(*) AS c, MIN(created_at) AS oldest FROM runtime_work_items GROUP BY role, status",
    ).all().map((row) => ({ ...row }));
    const envelopes = db.prepare(
      `SELECT role, COUNT(*) AS c, ROUND(AVG(used_tokens),0) AS avg_used, ROUND(AVG(budget_tokens),0) AS avg_budget
         FROM context_envelopes GROUP BY role`,
    ).all().map((row) => ({ ...row }));
    const verification = db.prepare(
      "SELECT status, COUNT(*) AS c FROM verification_jobs GROUP BY status",
    ).all().map((row) => ({ ...row }));
    const results = db.prepare(
      "SELECT outcome, applied, COUNT(*) AS c FROM verification_results GROUP BY outcome, applied",
    ).all().map((row) => ({ ...row }));
    const providerHealth = db.prepare(
      "SELECT provider_key, consecutive_failures, last_error_kind, next_retry_at FROM provider_health ORDER BY updated_at DESC LIMIT 50",
    ).all().map((row) => ({ ...row }));
    const unknowns = db.prepare(
      "SELECT COUNT(*) AS c FROM tool_calls WHERE status = 'unknown'",
    ).get().c;
    const intents = db.prepare(
      "SELECT status, COUNT(*) AS c FROM intents GROUP BY status",
    ).all().map((row) => ({ ...row }));
    return {
      at: new Date().toISOString(),
      runs: { by_role_status: runsByRole },
      tools: { by_name_status: toolCalls, unknown_results: unknowns },
      projection: { lag_by_project: projectionLag },
      work_items: { by_role_status: workItems },
      context: { envelopes_by_role: envelopes },
      verification: { jobs_by_status: verification, results },
      provider: { health: providerHealth },
      intents: { by_status: intents },
      cost: { note: "未配置单价与计量口径：费用显示为不可计算（报告 §19.2）" },
    };
  });
}

/**
 * 打开一个运行事件流（SSE）。事件族：
 *   ready        — 已定位会话与游标
 *   event        — 已提交的 session 事件（seq 单调）
 *   delta        — 正在生成的可见文本增量（transient，可能因断线丢失）
 *   attempt-end  — 一次模型尝试结束（committed 或 abandoned）
 *   heartbeat    — 保活
 */
async function openRunStream({ ctx, service, runId, after, req, res }) {
  const run = await readRun(service.pctx, { runId });
  if (!run) {
    json(res, 404, { code: "NOT_FOUND", message: `run 不存在：${runId}` });
    return;
  }
  const sessionId = run.native_session_id;
  if (!sessionId) {
    json(res, 409, { code: "PRECONDITION_INVALID", message: "run 尚未绑定原生会话（planned）" });
    return;
  }
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  const send = (payload) => {
    if (res.writableEnded) return;
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };
  send({ type: "ready", runId, sessionId, cursor: after });

  // 已提交事件：按游标续传（seq 连续，跳号由适配器抛错）。
  const eventsAbort = new AbortController();
  void (async () => {
    try {
      for await (const event of service.adapter.events(runId, { after })) {
        if (eventsAbort.signal.aborted) return;
        send({ type: "event", seq: event.seq, event });
      }
    } catch (error) {
      if (!eventsAbort.signal.aborted) send({ type: "error", code: error?.code ?? "STREAM_ERROR", message: error?.message ?? String(error) });
    }
  })();

  // 可见文本增量：只转发本会话的 assistant 帧。
  const dispose = ctx.on("agent/assistant-stream", ({ agent, frame }) => {
    if (String(agent?.session?.id ?? "") !== sessionId) return;
    if (frame?.type === "chunk" && frame.chunk?.type === "text-delta") {
      send({ type: "delta", attemptId: String(frame.attemptId), index: frame.index, text: frame.chunk.text });
    } else if (frame?.type === "end") {
      send({ type: "attempt-end", attemptId: String(frame.attemptId), outcome: frame.outcome });
    }
  });

  const heartbeat = setInterval(() => {
    if (res.writableEnded) return;
    res.write(": heartbeat\n\n");
  }, 15_000);
  if (typeof heartbeat.unref === "function") heartbeat.unref();

  const cleanup = () => {
    eventsAbort.abort();
    dispose();
    clearInterval(heartbeat);
    if (!res.writableEnded) res.end();
  };
  req.on("close", cleanup);
  res.on("close", cleanup);
}

/** 项目级 SSE 实时推送：替代前端多路高频轮询，按 150ms 合并推送 invalidate 脉冲。 */
function openProjectEventStream({ service, projectId, req, res }) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  const send = (payload) => {
    if (res.writableEnded) return;
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };
  send({ type: "ready", projectId, at: new Date().toISOString() });

  let debounceTimer = null;
  let pendingKind = "update";
  const dispose = typeof service.onProjectPulse === "function"
    ? service.onProjectPulse(projectId, (evt) => {
        pendingKind = evt?.kind ?? "update";
        if (debounceTimer !== null) return;
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          send({ type: "invalidate", kind: pendingKind, at: new Date().toISOString() });
        }, 150);
        if (typeof debounceTimer.unref === "function") debounceTimer.unref();
      })
    : () => {};

  const heartbeat = setInterval(() => {
    if (res.writableEnded) return;
    res.write(": heartbeat\n\n");
  }, 15_000);
  if (typeof heartbeat.unref === "function") heartbeat.unref();

  const cleanup = () => {
    if (debounceTimer !== null) { clearTimeout(debounceTimer); debounceTimer = null; }
    dispose();
    clearInterval(heartbeat);
    if (!res.writableEnded) res.end();
  };
  req.on("close", cleanup);
  res.on("close", cleanup);
}

export function registerExplorationHttp(webCtx, { service, api, ctx }) {
  const route = {
    kind: "prefix",
    path: BASE,
    handler: async (req, res) => {
      try {
        const url = new URL(req.url ?? "/", "http://localhost");
        // T22：流式事件（SSE）。committed 事件按 seq 续传；原生 assistant 帧提供
        // 逐字增量（进程内瞬时，断线即丢，符合报告 §8.5 的 partial 语义）。
        const restPath = url.pathname.startsWith(BASE) ? url.pathname.slice(BASE.length) : url.pathname;
        const projectEventsMatch = /^\/projects\/([^/]+)\/events$/.exec(restPath);
        if (projectEventsMatch && (req.method ?? "GET") === "GET") {
          openProjectEventStream({ service, projectId: decodeURIComponent(projectEventsMatch[1]), req, res });
          return;
        }
        const streamMatch = /^\/runs\/([^/]+)\/stream$/.exec(restPath);
        if (streamMatch && (req.method ?? "GET") === "GET") {
          await openRunStream({ ctx, service, runId: decodeURIComponent(streamMatch[1]), after: Number(url.searchParams.get("after") ?? 0) || 0, req, res });
          return;
        }
        const body = req.method === "GET" || req.method === "HEAD" ? {} : await readBody(req);
        const result = await handleExplorationRequest({
          service,
          api,
          method: req.method ?? "GET",
          pathname: url.pathname,
          query: url.searchParams,
          body,
        });
        json(res, result.status, result.body);
      } catch (error) {
        json(res, statusFor(error), { code: error?.code ?? "INTERNAL", message: error?.message ?? String(error) });
      }
    },
  };
  return webCtx.webServer.register(route);
}
