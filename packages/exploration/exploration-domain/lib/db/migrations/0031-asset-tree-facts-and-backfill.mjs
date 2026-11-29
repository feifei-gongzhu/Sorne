/**
 * 0031 —— 追加资产事实并整理历史扁平资产。
 *
 * 已有资产、关系和资源行不会删除；可确定的父节点关系自动补齐，
 * 无法唯一确认归属的资产保留原节点并写入 migration_review 诊断。
 */
export const version = 31;
export const description = "追加资产事实并安全归并历史资产树";

const IDENTITY_VERSION = "asset-identity-v1";
const MIGRATION_ACTOR = "asset-tree-migration";

function normalizeProductKey(value) {
  let key = String(value ?? "").normalize("NFKC").trim().replace(/\s+/g, " ");
  key = key
    .replace(/[（(][^）)]*[）)]/g, " ")
    .replace(/\b(?:v)?\d+(?:\.\d+)*(?:\.x)?\b/gi, " ")
    .replace(/\b(?:19|20)\d{2}\s*[-–~至]\s*(?:(?:19|20)?\d{2})?\s*(?:系列|版本)?/g, " ")
    .replace(/版本(?:无法确认|待确认|不明|未知)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (/tongda\s*oa|通达\s*oa|tongda\s*2000|\bmyoa\b/i.test(key)) key = "通达OA";
  return key === "" ? String(value ?? "").trim() : key;
}

function splitProductVersion(value) {
  const text = String(value ?? "").normalize("NFKC").trim().replace(/\s+/g, " ");
  const match = /(?:^|[\s(（\[【])((?:v|ver(?:sion)?\.?\s*)?\d+(?:\.\d+)*(?:\.x)?(?:\s*[–~—-]\s*\d+(?:\.\d+)*)?|(?:19|20)\d{2}\s*(?:版|系列|代)?)/i.exec(text);
  if (!match) return null;
  const uncertain = /版本(?:无法确认|待确认|不明|未知)/.test(text);
  return `${match[1].replace(/\s+/g, " ").trim()}${uncertain ? "（候选·版本无法确认）" : ""}`;
}

function normalizeLegacyProduct(value) {
  const text = String(value ?? "").normalize("NFKC").trim().replace(/\s+/g, " ");
  const knownFamily = /tongda\s*oa|通达\s*oa|tongda\s*2000|\bmyoa\b/i.test(text);
  const explicitVersion = /(?:^|\s)(?:v|ver(?:sion)?\.?\s*)\d/i.test(text);
  if (!knownFamily && !explicitVersion) return { familyKey: text, versionKey: null };
  return { familyKey: normalizeProductKey(text), versionKey: splitProductVersion(text) };
}

function normalizeLegacyServiceKey(value) {
  const text = String(value ?? "").normalize("NFKC").trim();
  const match = /^([a-z][a-z0-9+.-]*):\/\/(\[[^\]]+\]|[^/:]+)(?::(\d+))?\/?$/i.exec(text);
  if (!match) return text;
  const scheme = match[1].toLowerCase();
  const rawHost = match[2];
  const host = /^[\x00-\x7F]*$/.test(rawHost) ? rawHost.toLowerCase() : rawHost;
  const port = match[3] ? Number(match[3]) : null;
  const defaultPort = scheme === "http" ? 80 : scheme === "https" ? 443 : null;
  return `${scheme}://${host}${port !== null && port !== defaultPort ? `:${port}` : ""}`;
}

function allowedParentTypes(assetType) {
  switch (assetType) {
    case "product": return new Set(["host", "service"]);
    case "version": return new Set(["product", "component", "technology"]);
    case "entry": return new Set(["host", "service", "product", "component", "technology"]);
    case "component":
    case "technology": return new Set(["host", "service", "product", "component", "technology"]);
    default: return new Set();
  }
}

function nextId(db, kind, prefix) {
  db.prepare("INSERT INTO id_sequences (project_id, kind, next_val) VALUES ('_global', ?, 2) ON CONFLICT DO NOTHING").run(kind);
  const row = db.prepare("SELECT next_val FROM id_sequences WHERE project_id = '_global' AND kind = ?").get(kind);
  db.prepare("UPDATE id_sequences SET next_val = ? WHERE project_id = '_global' AND kind = ?").run(row.next_val + 1, kind);
  return `${prefix}-${String(row.next_val).padStart(4, "0")}`;
}

function addMigrationRecord(db, row, { status, target = null, candidates = [], reason }) {
  db.prepare(`INSERT OR REPLACE INTO asset_tree_migration
    (project_id, asset_id, status, target_asset_id, candidate_ids, reason, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(row.project_id, row.id, status, target, JSON.stringify(candidates), reason, new Date().toISOString());
}

function addLegacyFact(db, asset, value) {
  const id = nextId(db, "asset_fact", "AF");
  db.prepare(`INSERT OR IGNORE INTO asset_facts
    (id, project_id, asset_id, fact_kind, fact_value, source_ref, created_at, created_by, created_seq)
    VALUES (?, ?, ?, 'legacy_identity', ?, NULL, ?, ?, ?)`)
    .run(id, asset.project_id, asset.id, value, new Date().toISOString(), MIGRATION_ACTOR, asset.created_seq);
}

/** Apply deterministic, project-local hierarchy inference while preserving old IDs. */
export function up(db) {
  db.exec(`
    CREATE TABLE asset_facts (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      asset_id TEXT NOT NULL REFERENCES assets(id),
      fact_kind TEXT NOT NULL,
      fact_value TEXT NOT NULL,
      source_ref TEXT,
      created_at TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_seq INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX idx_asset_facts_identity
      ON asset_facts (project_id, asset_id, fact_kind, fact_value, COALESCE(source_ref, ''));
    CREATE INDEX idx_asset_facts_asset ON asset_facts (project_id, asset_id, created_seq);

    CREATE TABLE asset_tree_migration (
      project_id TEXT NOT NULL REFERENCES projects(id),
      asset_id TEXT NOT NULL REFERENCES assets(id),
      status TEXT NOT NULL CHECK (status IN ('reparented','merged','review','root')),
      target_asset_id TEXT,
      candidate_ids TEXT NOT NULL DEFAULT '[]',
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (project_id, asset_id)
    );
    CREATE INDEX idx_asset_tree_migration_review
      ON asset_tree_migration (project_id, status);
  `);

  const projects = db.prepare("SELECT id FROM projects ORDER BY id").all();
  for (const project of projects) migrateProject(db, project.id);
}

function migrateProject(db, projectId) {
  const rows = db.prepare("SELECT * FROM assets WHERE project_id = ? ORDER BY created_seq, id").all(projectId);
  const byId = new Map(rows.map((row) => [row.id, row]));
  let active = rows.filter((row) => row.merged_into === null);
  const activeById = new Map(active.map((row) => [row.id, row]));
  const roots = active.filter((row) => row.parent_asset_id === null);
  const desiredParent = new Map(active.map((row) => [row.id, row.parent_asset_id]));
  const desiredType = new Map(active.map((row) => [row.id, row.asset_type === "service" ? "host" : row.asset_type === "technology" ? "component" : row.asset_type]));
  const desiredKey = new Map(active.map((row) => [row.id, row.canonical_key]));
  const desiredVersion = new Map(active.map((row) => [row.id, row.canonicalization_version]));
  const decisions = new Map();

  for (const asset of active.filter((row) => row.asset_type === "host" || row.asset_type === "service")) {
    const canonicalKey = normalizeLegacyServiceKey(asset.canonical_key);
    if (canonicalKey !== asset.canonical_key || asset.asset_type !== "host" || asset.canonicalization_version !== "service-identity-v1") {
      desiredType.set(asset.id, "host");
      desiredKey.set(asset.id, canonicalKey);
      desiredVersion.set(asset.id, "service-identity-v1");
      if (canonicalKey !== asset.canonical_key) addLegacyFact(db, asset, asset.canonical_key);
      decisions.set(asset.id, { status: "root", reason: "主机身份统一为 service-identity-v1", target: asset.parent_asset_id, candidates: [] });
    }
  }

  // Product labels that already contain a version become family nodes with a version child.
  for (const asset of active.filter((row) => row.asset_type === "product")) {
    const oldKey = asset.canonical_key;
    const { familyKey, versionKey } = normalizeLegacyProduct(oldKey);
    desiredKey.set(asset.id, familyKey);
    desiredVersion.set(asset.id, IDENTITY_VERSION);
    if (familyKey !== oldKey || asset.canonicalization_version !== IDENTITY_VERSION) {
      if (oldKey !== familyKey) addLegacyFact(db, asset, oldKey);
      decisions.set(asset.id, { status: "root", reason: "产品键归一到产品族身份", target: asset.parent_asset_id, candidates: [] });
    }
    if (versionKey) {
      const versionId = ensureVersionChild(db, projectId, asset, versionKey);
      if (!activeById.has(versionId)) {
        const versionRow = db.prepare("SELECT * FROM assets WHERE project_id = ? AND id = ?").get(projectId, versionId);
        active.push(versionRow);
        activeById.set(versionId, versionRow);
        byId.set(versionId, versionRow);
        desiredParent.set(versionId, asset.id);
        desiredType.set(versionId, versionRow.asset_type);
        desiredKey.set(versionId, versionRow.canonical_key);
        desiredVersion.set(versionId, versionRow.canonicalization_version);
      }
    }
  }

  const hosts = active.filter((row) => row.asset_type === "host" || row.asset_type === "service");
  const products = active.filter((row) => row.asset_type === "product");
  const parentsByChild = new Map();
  const relationRows = db.prepare(`SELECT from_id, to_id, relation_type FROM relations
    WHERE project_id = ? AND retracted_at IS NULL AND relation_type IN ('derived_from','targets','related_to')`)
    .all(projectId);
  for (const relation of relationRows) {
    const pairs = [[relation.from_id, relation.to_id], [relation.to_id, relation.from_id]];
    for (const [childId, parentId] of pairs) {
      const child = activeById.get(childId);
      const parent = activeById.get(parentId);
      if (!child || !parent || !allowedParentTypes(child.asset_type).has(parent.asset_type)) continue;
      const set = parentsByChild.get(childId) ?? new Set();
      set.add(parentId);
      parentsByChild.set(childId, set);
    }
  }

  // Resolve product roots first so later component/entry inference can collapse
  // duplicate product aliases that will converge on the same host and family key.
  for (const asset of roots.filter((row) => row.asset_type === "product")) {
    let candidates = [...(parentsByChild.get(asset.id) ?? [])];
    if (candidates.length === 0) candidates = hosts.map((row) => row.id);
    candidates = [...new Set(candidates)];
    if (candidates.length === 1) {
      desiredParent.set(asset.id, candidates[0]);
      decisions.set(asset.id, { status: "reparented", reason: "唯一合法主机候选", target: candidates[0], candidates });
    } else if (candidates.length > 1) {
      decisions.set(asset.id, { status: "review", reason: "存在多个主机候选，未自动猜测", target: null, candidates });
    }
  }

  const productsByInstance = new Map();
  for (const product of products) {
    const key = JSON.stringify([desiredKey.get(product.id), desiredParent.get(product.id)]);
    if (!productsByInstance.has(key)) productsByInstance.set(key, product.id);
  }
  const uniqueProducts = [...productsByInstance.values()];
  for (const asset of roots) {
    if (["host", "service", "domain", "ip", "product"].includes(asset.asset_type)) continue;
    let candidates = [...(parentsByChild.get(asset.id) ?? [])];
    if (candidates.length === 0 && asset.asset_type === "version") {
      const sourceKey = normalizeProductKey(asset.original_input);
      const exact = products.filter((row) => row.id !== asset.id && desiredKey.get(row.id) === sourceKey);
      const exactInstances = new Map(exact.map((row) => [JSON.stringify([desiredKey.get(row.id), desiredParent.get(row.id)]), row.id]));
      candidates = exactInstances.size > 0 ? [...exactInstances.values()] : uniqueProducts;
    } else if (candidates.length === 0 && ["entry", "component", "technology"].includes(asset.asset_type)) {
      candidates = uniqueProducts;
      if (candidates.length === 0) candidates = hosts.map((row) => row.id);
    }
    candidates = [...new Set(candidates)].filter((id) => id !== asset.id);
    if (candidates.length === 1) {
      desiredParent.set(asset.id, candidates[0]);
      decisions.set(asset.id, { status: "reparented", reason: "唯一合法父资产候选", target: candidates[0], candidates });
    } else if (candidates.length > 1) {
      decisions.set(asset.id, { status: "review", reason: "存在多个合法父资产候选，未自动猜测", target: null, candidates });
    } else if (["version", "entry", "component", "technology"].includes(asset.asset_type)) {
      decisions.set(asset.id, { status: "review", reason: "没有可确定的父资产候选，保留为根节点", target: null, candidates: [] });
    }
  }

  // Merge only exact identities that become siblings under the inferred tree.
  const mergedInto = new Map();
  for (let pass = 0; pass < active.length; pass += 1) {
    const groups = new Map();
    for (const asset of active) {
      if (mergedInto.has(asset.id)) continue;
      const parentId = resolveId(desiredParent.get(asset.id), mergedInto);
      const key = JSON.stringify([parentId, desiredType.get(asset.id), desiredVersion.get(asset.id), desiredKey.get(asset.id)]);
      const group = groups.get(key) ?? [];
      group.push(asset);
      groups.set(key, group);
    }
    let changed = false;
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      group.sort((a, b) => {
        const aAlreadyPlaced = a.parent_asset_id === desiredParent.get(a.id);
        const bAlreadyPlaced = b.parent_asset_id === desiredParent.get(b.id);
        if (aAlreadyPlaced !== bAlreadyPlaced) return aAlreadyPlaced ? -1 : 1;
        return Number(a.created_seq) - Number(b.created_seq) || String(a.id).localeCompare(String(b.id));
      });
      const target = group[0];
      for (const source of group.slice(1)) {
        mergedInto.set(source.id, target.id);
        desiredParent.set(source.id, desiredParent.get(target.id));
        decisions.set(source.id, { status: "merged", reason: "迁移后同父同身份，保留最早节点并记录别名", target: target.id, candidates: [target.id] });
        for (const child of active) {
          if (desiredParent.get(child.id) === source.id) desiredParent.set(child.id, target.id);
        }
        changed = true;
      }
    }
    if (!changed) break;
  }

  for (const [sourceId, targetId] of mergedInto) {
    db.prepare("UPDATE assets SET merged_into = ? WHERE project_id = ? AND id = ?").run(targetId, projectId, sourceId);
    const source = byId.get(sourceId);
    const relationId = nextId(db, "relation", "R");
    db.prepare(`INSERT INTO relations
      (id, project_id, from_id, to_id, relation_type, conditions, requires_state, source,
       valid_from_seq, retracted_at, created_at, created_by, created_seq)
      VALUES (?, ?, ?, ?, 'equivalent_to', '', '', 'asset_tree_migration', ?, NULL, ?, ?, ?)`)
      .run(relationId, projectId, sourceId, targetId, source.created_seq, new Date().toISOString(), MIGRATION_ACTOR, source.created_seq);
  }
  for (const asset of active) {
    if (mergedInto.has(asset.id)) continue;
    const nextType = desiredType.get(asset.id);
    const nextKey = desiredKey.get(asset.id);
    const nextVersion = desiredVersion.get(asset.id);
    const nextParent = resolveId(desiredParent.get(asset.id), mergedInto);
    if (nextType !== asset.asset_type || nextKey !== asset.canonical_key || nextVersion !== asset.canonicalization_version || nextParent !== asset.parent_asset_id) {
      db.prepare(`UPDATE assets SET asset_type = ?, canonical_key = ?, canonicalization_version = ?, parent_asset_id = ?
        WHERE project_id = ? AND id = ?`)
        .run(nextType, nextKey, nextVersion, nextParent, projectId, asset.id);
      decisions.set(asset.id, { status: "reparented", reason: "历史资产按唯一身份规则归一并挂入资产树", target: nextParent, candidates: nextParent ? [nextParent] : [] });
    }
  }

  for (const [assetId, decision] of decisions) {
    const asset = byId.get(assetId);
    if (asset) addMigrationRecord(db, asset, decision);
  }
}

function ensureVersionChild(db, projectId, product, versionKey) {
  const existing = db.prepare(`SELECT id FROM assets WHERE project_id = ? AND parent_asset_id = ? AND asset_type = 'version'
    AND canonicalization_version = ? AND canonical_key = ? AND merged_into IS NULL`)
    .get(projectId, product.id, IDENTITY_VERSION, versionKey);
  if (existing) return existing.id;
  const id = nextId(db, "asset", "A");
  const seq = db.prepare("SELECT COALESCE(MAX(created_seq), 0) + 1 AS n FROM assets WHERE project_id = ?").get(projectId).n;
  db.prepare(`INSERT INTO assets
    (id, project_id, parent_asset_id, asset_type, canonicalization_version, canonical_key, original_input,
     scope_status, created_at, created_by, created_seq, merged_into)
    VALUES (?, ?, ?, 'version', ?, ?, ?, 'pending', ?, ?, ?, NULL)`)
    .run(id, projectId, product.id, IDENTITY_VERSION, versionKey, product.original_input, new Date().toISOString(), MIGRATION_ACTOR, seq);
  return id;
}

function resolveId(id, mergedInto) {
  let current = id;
  const seen = new Set();
  while (current && mergedInto.has(current) && !seen.has(current)) {
    seen.add(current);
    current = mergedInto.get(current);
  }
  return current ?? null;
}
