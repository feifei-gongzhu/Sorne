/**
 * 资产分层记忆树（MemWalker）——只读视图。
 *
 * 设计要点（v1.6 资产纠偏）：
 *   - 资产不是扁平记录：`assets.parent_asset_id` 表达真实对象关系，本模块把
 *     层级还原成树，并给出每个节点的路径、分组（版本/入口/技术组件）与计数；
 *   - 版本/入口/组件是产品节点的子节点，不是同级的“另一个产品”；
 *   - 任务围绕资产节点展开：`intents.target_asset_ids` 已持久化锚点，这里按节点
 *     聚合，Planner 据此沿未解决分支继续，而不是重复派生平行意图；
 *   - 合并不删除节点：`merged_into` 指向保留节点，读取视图把被合并节点列为
 *     `aliases`（带原编号），证据/关系仍可回读，但不再出现在树里当独立资产；
 *   - 读取模型不写入任何业务表（与 records-read 同合同）。
 */
import { apiError } from "../errors.mjs";
import { getStore } from "./record-service.mjs";

const OPEN_INTENT_STATUS = new Set(["proposed", "queued", "running", "in_flight", "suspended", "blocked"]);

function parseJson(text, fallback) {
  try { return JSON.parse(text); } catch { return fallback; }
}

function locateProject(db, projectId) {
  const project = db.prepare("SELECT id, name, status FROM projects WHERE id = ?").get(projectId);
  if (!project) throw apiError("NOT_FOUND", `项目不存在：${projectId}`);
  return project;
}

/** 阅读顺序：版本 → 入口 → 技术组件 → 子产品（同层排序，便于沿分支继续）。 */
const TYPE_RANK = Object.freeze({
  version: 0, entry: 1, component: 2, technology: 2, product: 3, host: 4, service: 4, domain: 5, ip: 5,
});

const TYPE_GROUP = Object.freeze({
  host: "hosts",
  service: "hosts",
  product: "products",
  version: "versions",
  entry: "entries",
  component: "components",
  technology: "components",
  domain: "related",
  ip: "related",
});

function nodeView(row, extra = {}) {
  return {
    id: row.id,
    project_id: row.project_id,
    parent_asset_id: row.parent_asset_id ?? null,
    asset_type: row.asset_type,
    canonical_key: row.canonical_key,
    original_input: row.original_input ?? null,
    canonicalization_version: row.canonicalization_version ?? null,
    created_at: row.created_at,
    ...extra,
  };
}

/**
 * 资产树（默认排除已合并节点；被合并节点作为目标节点的 aliases 暴露）。
 * @param {{ projectId: string, rootId?: string|null, includeTasks?: boolean, maxNodes?: number }} input
 */
export async function readAssetTree(pctx, {
  projectId, rootId = null, includeTasks = true, maxNodes = 500,
} = {}) {
  if (!projectId || typeof projectId !== "string") throw apiError("BAD_REQUEST", "readAssetTree 需要 projectId");
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const project = locateProject(db, projectId);
    const rows = db
      .prepare(`SELECT * FROM assets WHERE project_id = ? AND merged_into IS NULL ORDER BY created_seq`)
      .all(projectId);
    const mergedRows = db
      .prepare(`SELECT id, merged_into, asset_type, canonical_key, original_input FROM assets
                 WHERE project_id = ? AND merged_into IS NOT NULL`)
      .all(projectId);
    const aliases = new Map();
    const aliasTargetById = new Map();
    for (const row of mergedRows) {
      const list = aliases.get(row.merged_into) ?? [];
      list.push({ id: row.id, asset_type: row.asset_type, canonical_key: row.canonical_key, original_input: row.original_input });
      aliases.set(row.merged_into, list);
      aliasTargetById.set(row.id, row.merged_into);
    }
    const migrationReviewRows = db.prepare(`SELECT asset_id, candidate_ids, reason FROM asset_tree_migration
      WHERE project_id = ? AND status = 'review' ORDER BY asset_id`).all(projectId);
    const migrationReviewById = new Map(migrationReviewRows.map((row) => [row.asset_id, {
      candidate_ids: parseJson(row.candidate_ids, []), reason: row.reason,
    }]));

    const byId = new Map(rows.map((row) => [row.id, row]));
    const children = new Map();
    const roots = [];
    for (const row of rows) {
      const parent = row.parent_asset_id && byId.has(row.parent_asset_id) ? row.parent_asset_id : null;
      if (parent === null) { roots.push(row); continue; }
      const list = children.get(parent) ?? [];
      list.push(row);
      children.set(parent, list);
    }

    // 任务锚点：intents.target_asset_ids 是 JSON 数组（程序写入，读取容错）。
    const tasksByAsset = new Map();
    if (includeTasks) {
      const intents = db
        .prepare(`SELECT id, question, kind, status, target_asset_ids, priority FROM intents
                   WHERE project_id = ? ORDER BY created_seq`)
        .all(projectId);
      for (const intent of intents) {
        for (const sourceAssetId of parseJson(intent.target_asset_ids, [])) {
          const assetId = aliasTargetById.get(sourceAssetId) ?? sourceAssetId;
          const list = tasksByAsset.get(assetId) ?? [];
          list.push({
            id: intent.id,
            question: intent.question,
            kind: intent.kind,
            status: intent.status,
            priority: intent.priority,
            open: OPEN_INTENT_STATUS.has(intent.status),
          });
          tasksByAsset.set(assetId, list);
        }
      }
    }

    const resourceCounts = new Map();
    for (const row of db.prepare(`SELECT service_asset_id AS id, COUNT(*) AS c FROM resources
      WHERE project_id = ? AND service_asset_id IS NOT NULL GROUP BY service_asset_id`).all(projectId)) {
      const id = aliasTargetById.get(row.id) ?? row.id;
      resourceCounts.set(id, (resourceCounts.get(id) ?? 0) + row.c);
    }
    const relationCounts = new Map();
    for (const row of db.prepare(`SELECT endpoint_id AS id, COUNT(*) AS c FROM (
      SELECT from_id AS endpoint_id FROM relations WHERE project_id = ? AND retracted_at IS NULL
      UNION ALL
      SELECT to_id AS endpoint_id FROM relations WHERE project_id = ? AND retracted_at IS NULL
    ) GROUP BY endpoint_id`).all(projectId, projectId)) {
      const id = aliasTargetById.get(row.id) ?? row.id;
      relationCounts.set(id, (relationCounts.get(id) ?? 0) + row.c);
    }
    const vulnCounts = new Map();
    for (const row of db.prepare(`SELECT asset_id AS id, COUNT(*) AS c FROM vulnerabilities
      WHERE project_id = ? AND status = 'confirmed' AND asset_id IS NOT NULL
      GROUP BY asset_id`).all(projectId)) {
      const id = aliasTargetById.get(row.id) ?? row.id;
      vulnCounts.set(id, (vulnCounts.get(id) ?? 0) + row.c);
    }
    const credByHost = new Map();
    try {
      for (const row of db.prepare(`SELECT target_origin FROM project_credentials
        WHERE project_id = ? AND status = 'active'`).all(projectId)) {
        if (!row.target_origin) continue;
        try {
          const host = new URL(row.target_origin).hostname.toLowerCase();
          credByHost.set(host, (credByHost.get(host) ?? 0) + 1);
        } catch { /* 非标准 URL 忽略 */ }
      }
    } catch { /* 旧库尚未建表时忽略 */ }
    const hostOfAsset = (key) => {
      const text = String(key ?? "").trim();
      if (!text) return "";
      try {
        return new URL(/^https?:\/\//i.test(text) ? text : `http://${text}`).hostname.toLowerCase();
      } catch {
        return "";
      }
    };

    const limit = Math.max(1, Number(maxNodes) || 500);
    let emitted = 0;
    const truncated = { value: false };

    const build = (row, path, depth) => {
      emitted += 1;
      if (emitted > limit) { truncated.value = true; return null; }
      const ordered = [...(children.get(row.id) ?? [])].sort(
        (a, b) => (TYPE_RANK[a.asset_type] ?? 9) - (TYPE_RANK[b.asset_type] ?? 9) || String(a.created_seq).localeCompare(String(b.created_seq)),
      );
      const kids = ordered.map((child) => build(child, [...path, row.id], depth + 1));
      const groups = { versions: [], entries: [], components: [], products: [], hosts: [], related: [] };
      for (const child of kids) {
        if (child === null) continue;
        (groups[TYPE_GROUP[child.asset_type] ?? "related"] ?? groups.related).push(child.id);
      }
      const tasks = tasksByAsset.get(row.id) ?? [];
      const validKids = kids.filter(Boolean);
      const directVulns = vulnCounts.get(row.id) ?? 0;
      const subtreeVulns = directVulns + validKids.reduce((sum, child) => sum + (child.counts?.subtree_vulnerabilities ?? 0), 0);
      const activeCreds = (row.asset_type === "host" || row.asset_type === "service")
        ? (credByHost.get(hostOfAsset(row.canonical_key)) ?? 0)
        : 0;
      const counts = {
        children: validKids.length,
        open_tasks: tasks.filter((task) => task.open).length,
        tasks: tasks.length,
        resources: resourceCounts.get(row.id) ?? 0,
        relations: relationCounts.get(row.id) ?? 0,
        vulnerabilities: directVulns,
        subtree_vulnerabilities: subtreeVulns,
        active_credentials: activeCreds,
      };
      return nodeView(row, {
        path: [...path, row.id],
        depth,
        groups,
        children: validKids,
        tasks,
        counts,
        aliases: aliases.get(row.id) ?? [],
        migration_review: migrationReviewById.get(row.id) ?? null,
      });
    };

    const startRows = rootId
      ? rows.filter((row) => row.id === rootId)
      : roots;
    if (rootId && startRows.length === 0) {
      const merged = db.prepare("SELECT merged_into FROM assets WHERE project_id = ? AND id = ?").get(projectId, rootId);
      if (merged?.merged_into) {
        throw apiError("PRECONDITION_INVALID", `资产 ${rootId} 已合并到 ${merged.merged_into}，请读取保留节点`);
      }
      throw apiError("NOT_FOUND", `资产不存在：${rootId}`);
    }
    const pathOf = (row) => {
      const path = [];
      let current = row;
      const seen = new Set();
      while (current) {
        if (seen.has(current.id)) break;
        seen.add(current.id);
        path.unshift(current.id);
        current = current.parent_asset_id ? byId.get(current.parent_asset_id) : null;
      }
      return path.slice(0, -1);
    };
    const tree = startRows.map((row) => build(row, pathOf(row), pathOf(row).length)).filter(Boolean);

    const allTasks = [...tasksByAsset.values()].flat();
    const anchoredIds = new Set([...tasksByAsset.keys()]);
    const unanchored = includeTasks
      ? db.prepare(`SELECT id, question, kind, status, priority, target_asset_ids FROM intents
                     WHERE project_id = ? ORDER BY created_seq`).all(projectId)
        .filter((intent) => {
          const targets = parseJson(intent.target_asset_ids, []);
          return targets.length === 0 || !targets.some((id) => anchoredIds.has(id));
        })
        .map((intent) => ({
          id: intent.id, question: intent.question, kind: intent.kind,
          status: intent.status, priority: intent.priority,
          open: OPEN_INTENT_STATUS.has(intent.status),
        }))
      : [];

    return {
      project: { id: project.id, name: project.name, status: project.status },
      generated_at: new Date().toISOString(),
      stats: {
        nodes: rows.length,
        merged: mergedRows.length,
        roots: roots.length,
        open_tasks: allTasks.filter((task) => task.open).length,
        unanchored_tasks: unanchored.length,
        migration_review: migrationReviewRows.length,
      },
      migration_review: migrationReviewRows.map((row) => ({
        asset_id: row.asset_id,
        candidate_ids: parseJson(row.candidate_ids, []),
        reason: row.reason,
      })),
      // 历史任务可能没有资产锚点：不篡改数据，单独列出提示重新规划锚定。
      unanchored_tasks: unanchored,
      truncated: truncated.value,
      roots: tree,
    };
  });
}

/** 单个资产节点详情：路径、子节点、别名、资源、相关观察、关系与任务。 */
export async function readAssetNode(pctx, { projectId, assetId } = {}) {
  if (!projectId || typeof projectId !== "string") throw apiError("BAD_REQUEST", "readAssetNode 需要 projectId");
  if (!assetId || typeof assetId !== "string") throw apiError("BAD_REQUEST", "readAssetNode 需要 assetId");
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    locateProject(db, projectId);
    const row = db.prepare("SELECT * FROM assets WHERE project_id = ? AND id = ?").get(projectId, assetId);
    if (!row) {
      const merged = db.prepare("SELECT merged_into FROM assets WHERE project_id = ? AND id = ?").get(projectId, assetId);
      if (!merged) throw apiError("NOT_FOUND", `资产不存在：${assetId}`);
      // 已合并节点：把读取重定向到保留节点，并显式说明。
      const target = db.prepare("SELECT * FROM assets WHERE project_id = ? AND id = ?").get(projectId, merged.merged_into);
      if (!target) throw apiError("NOT_FOUND", `资产 ${assetId} 的合并目标不存在`);
      return { ...shapeNode(db, projectId, target), redirected_from: assetId };
    }
    return shapeNode(db, projectId, row);

    function shapeNode(db2, projectId2, asset) {
      const children = db2
        .prepare(`SELECT * FROM assets WHERE project_id = ? AND parent_asset_id = ? AND merged_into IS NULL ORDER BY created_seq`)
        .all(projectId2, asset.id)
        .map((child) => nodeView(child));
      const aliases = db2
        .prepare(`SELECT id, asset_type, canonical_key, original_input FROM assets WHERE project_id = ? AND merged_into = ?`)
        .all(projectId2, asset.id);
      const relatedIds = [...new Set([asset.id, ...aliases.map((alias) => alias.id)])];
      const idSlots = relatedIds.map(() => "?").join(",");
      const resources = db2
        .prepare(`SELECT id, method, url_exact, created_at FROM resources
                   WHERE project_id = ? AND (service_asset_id IN (${idSlots}) OR asset_id IN (${idSlots}))
                   ORDER BY created_seq DESC LIMIT 50`)
        .all(projectId2, ...relatedIds, ...relatedIds);
      const relations = db2
        .prepare(`SELECT id, from_id, to_id, relation_type FROM relations
                   WHERE project_id = ? AND retracted_at IS NULL
                     AND (from_id IN (${idSlots}) OR to_id IN (${idSlots}))
                   ORDER BY created_seq DESC LIMIT 100`)
        .all(projectId2, ...relatedIds, ...relatedIds);
      const facts = db2
        .prepare(`SELECT id, fact_kind, fact_value, source_ref, created_at FROM asset_facts
                   WHERE project_id = ? AND asset_id IN (${idSlots}) ORDER BY created_seq DESC LIMIT 100`)
        .all(projectId2, ...relatedIds);
      // Relations and appended fact sources keep original observation IDs intact after a merge.
      const relatedIdSet = new Set(relatedIds);
      const otherIds = [...new Set([
        ...relations.flatMap((rel) => [rel.from_id, rel.to_id]).filter((id) => !relatedIdSet.has(id)),
        ...facts.map((fact) => fact.source_ref).filter(Boolean),
      ])];
      const observations = otherIds.length === 0 ? [] : db2
        .prepare(`SELECT id, statement, capture_id, created_at FROM observations
                   WHERE project_id = ? AND id IN (${otherIds.map(() => "?").join(",")})
                   ORDER BY created_seq DESC LIMIT 50`)
        .all(projectId2, ...otherIds);
      const tasks = db2
        .prepare(`SELECT id, question, kind, status, priority, target_asset_ids FROM intents
                   WHERE project_id = ? ORDER BY created_seq`)
        .all(projectId2)
        .filter((intent) => parseJson(intent.target_asset_ids, []).some((id) => relatedIdSet.has(id)))
        .map((intent) => ({ ...intent, open: OPEN_INTENT_STATUS.has(intent.status) }));
      const migrationReview = db2.prepare(`SELECT candidate_ids, reason FROM asset_tree_migration
        WHERE project_id = ? AND asset_id = ? AND status = 'review'`).get(projectId2, asset.id);
      const path = [];
      let current = asset;
      const seen = new Set();
      while (current) {
        if (seen.has(current.id)) break;
        seen.add(current.id);
        path.unshift({ id: current.id, asset_type: current.asset_type, canonical_key: current.canonical_key });
        current = current.parent_asset_id
          ? db2.prepare("SELECT * FROM assets WHERE project_id = ? AND id = ?").get(projectId2, current.parent_asset_id)
          : null;
      }
      return {
        asset: nodeView(asset),
        path,
        children,
        aliases,
        resources,
        relations,
        evidence_observations: observations,
        facts,
        migration_review: migrationReview ? {
          candidate_ids: parseJson(migrationReview.candidate_ids, []),
          reason: migrationReview.reason,
        } : null,
        tasks,
      };
    }
  });
}
