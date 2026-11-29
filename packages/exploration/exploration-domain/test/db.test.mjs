/**
 * db 存储底座测试（自 Sorne test/smoke.test.mjs §3「存储底座」原样迁入）。
 *
 * 迁入的 4 个用例覆盖（用例体逐字保留，仅适配 import 与临时目录工具来源）：
 *   1. openDatabase：临时库迁移到最新 schema_version，§6.2 核心表与 §6.3 索引
 *      存在（含迁移幂等：再次 migrate 不重复应用）——迁移 + 幂等；
 *   2. 资产层级迁移（0012）保留跨规范化版本的历史资产及其外键引用——升级链；
 *   3. 并发 openDatabase 同一新库：单飞返回同一受控句柄，迁移只应用一次
 *      （同进程共用单一串行写队列）——写队列/并发；
 *   4. runSerial：串行短事务提交与回滚——事务。
 * 第 5 个用例为本段新增（移植 ask 要求）：全新空库一次性迁移到 0014 的冒烟。
 *
 * 初始化与路径适配（仅此两处偏离 Sorne 原文）：
 *   - 临时目录来自本包 test/helpers.mjs 的 makeTempDir（Sorne 原文同函数）；
 *   - 数据库文件仍按既有相对布局 <dataDir>/state/sorne.sqlite 构造参数注入，
 *     无环境变量、无绝对路径。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

import { listMigrations, openDatabase } from "../lib/db.mjs";
import { makeTempDir } from "./helpers.mjs";

test("openDatabase：临时库迁移到最新 schema_version，§6.2 核心表与 §6.3 索引存在", async () => {
  const dir = makeTempDir("sorne-db-smoke-");
  const store = await openDatabase({ file: join(dir, "state", "sorne.sqlite") });
  const latestVersion = (await listMigrations()).at(-1).version;
  try {
    assert.ok(latestVersion >= 7);
    assert.equal(store.schemaVersion, latestVersion);
    const tables = store.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r) => r.name);
    // §6.2 全部逻辑表均已建（抽查关键 12 张 + 全量计数见 BLUEPRINT §4）
    for (const t of [
      "projects", "scope_revisions", "assets", "resources", "blobs", "captures",
      "observations", "hypotheses", "facts", "vulnerabilities", "relations",
      "intents", "attempts", "tool_calls", "verification_jobs",
      "verification_results", "evidence_manifests", "evidence_memberships",
      "submissions", "outbox", "consumer_receipts", "subscriptions", "snapshots",
      "checkpoints", "plan_runs", "plan_revisions", "orchestration_decisions",
      "orchestration_actions", "worker_reports", "report_receipts",
      "report_revisions", "id_sequences", "reading_node_aliases",
      "reading_branch_overrides", "reading_bookmarks", "material_read_logs",
      "extraction_batches", "extraction_items",
      "check_records", "judgement_corrections",
      "branch_summaries",
      "branch_shelving",
      "asset_facts",
      "asset_tree_migration",
    ]) {
      assert.ok(tables.includes(t), `缺少表 ${t}`);
    }
    const indexes = store.db
      .prepare("SELECT name FROM sqlite_master WHERE type='index'")
      .all()
      .map((r) => r.name);
    for (const ix of [
      "idx_relations_from", "idx_relations_to", "idx_outbox_page",
      "idx_outbox_pending", "idx_intents_dispatch", "idx_intents_resume",
      "idx_attempts_active_assignment",
    ]) {
      assert.ok(indexes.includes(ix), `缺少索引 ${ix}`);
    }
    // snapshots.kind 允许 planner_view（§15.3 Planner 视图落点）
    await store.runSerial((db) => {
      db.prepare(
        "INSERT INTO projects (id, name, created_at, created_by) VALUES (?, ?, ?, ?)",
      ).run("PRJ-SMK", "冒烟项目", new Date().toISOString(), "smoke");
      db.prepare(
        `INSERT INTO snapshots (id, project_id, kind, snapshot_commit_seq, content_ref,
         schema_version, created_at, created_by, created_seq)
         VALUES (?, ?, 'planner_view', 1, 'mem://p', 1, ?, ?, 1)`,
      ).run("SNAP-P1", "PRJ-SMK", new Date().toISOString(), "smoke");
    });
    // 迁移幂等：再次 migrate 不重复应用
    assert.equal(await store.migrate(), latestVersion);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("资产层级迁移保留跨规范化版本的历史资产及其外键引用", async () => {
  const dir = makeTempDir();
  const file = join(dir, "sorne.sqlite");
  try {
    const legacy = new DatabaseSync(file);
    try {
      legacy.exec("CREATE TABLE schema_version (version INTEGER PRIMARY KEY, description TEXT, applied_at TEXT)");
      for (const migration of (await listMigrations()).filter(({ version }) => version < 12)) {
        migration.up(legacy);
        legacy.prepare("INSERT INTO schema_version VALUES (?, '', '')").run(migration.version);
      }
      legacy.exec(`
        INSERT INTO projects (id, name, created_at, created_by)
        VALUES ('PRJ-OLD', '历史项目', '2026-01-01', 'test');
        INSERT INTO assets
          (id, project_id, asset_type, canonicalization_version, canonical_key,
           original_input, created_at, created_by, created_seq)
        VALUES ('A-OLD1', 'PRJ-OLD', 'domain', 'v1', 'example.test', 'example.test', '', 'test', 1),
               ('A-OLD2', 'PRJ-OLD', 'domain', 'v2', 'example.test', 'example.test', '', 'test', 2);
        CREATE TABLE legacy_asset_refs (asset_id TEXT REFERENCES assets(id));
        INSERT INTO legacy_asset_refs VALUES ('A-OLD2');
      `);
    } finally {
      legacy.close();
    }
    const upgraded = await openDatabase({ file });
    try {
      assert.ok(upgraded.schemaVersion >= 14);
      assert.deepEqual(upgraded.db.prepare("SELECT id FROM assets ORDER BY id").all().map(({ id }) => id), ["A-OLD1", "A-OLD2"]);
      assert.equal(upgraded.db.prepare("SELECT asset_id FROM legacy_asset_refs").get().asset_id, "A-OLD2");
      assert.deepEqual(upgraded.db.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      upgraded.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("资产树迁移：唯一产品候选自动挂接，重复产品合并并保留版本与旧编号", async () => {
  const dir = makeTempDir("sorne-asset-tree-upgrade-");
  const file = join(dir, "sorne.sqlite");
  try {
    const legacy = new DatabaseSync(file);
    try {
      legacy.exec("CREATE TABLE schema_version (version INTEGER PRIMARY KEY, description TEXT, applied_at TEXT)");
      const migrations = (await listMigrations()).filter(({ version }) => version < 31);
      for (const migration of migrations) {
        migration.up(legacy);
        legacy.prepare("INSERT INTO schema_version VALUES (?, '', '')").run(migration.version);
      }
      legacy.exec(`
        INSERT INTO projects (id, name, created_at, created_by)
        VALUES ('PRJ-TREE-UP', '资产树升级', '2026-01-01', 'test');
        UPDATE id_sequences SET next_val = 100 WHERE project_id = '_global' AND kind IN ('asset', 'relation');
        INSERT INTO assets
          (id, project_id, parent_asset_id, asset_type, canonicalization_version, canonical_key, original_input,
           created_at, created_by, created_seq, merged_into)
        VALUES
          ('A-UP-HOST', 'PRJ-TREE-UP', NULL, 'host', 'D2-v1', 'http://oa.jou.edu.cn', 'http://oa.jou.edu.cn', '2026-01-01', 'test', 1, NULL),
          ('A-UP-KEEP', 'PRJ-TREE-UP', 'A-UP-HOST', 'product', 'asset-identity-v1', '通达OA', '通达OA', '2026-01-01', 'test', 2, NULL),
          ('A-UP-OLD', 'PRJ-TREE-UP', NULL, 'product', 'legacy-v1', 'Tongda2000 MYOA 2015', 'Tongda2000 MYOA 2015', '2026-01-01', 'test', 3, NULL),
          ('A-UP-VERSION', 'PRJ-TREE-UP', NULL, 'version', 'asset-identity-v1', '2015', 'Tongda2000 MYOA 2015', '2026-01-01', 'test', 4, NULL),
          ('A-UP-ENTRY', 'PRJ-TREE-UP', NULL, 'entry', 'asset-identity-v1', '/login', '/login', '2026-01-01', 'test', 5, NULL),
          ('A-UP-COMP', 'PRJ-TREE-UP', NULL, 'component', 'asset-identity-v1', 'nginx', 'nginx', '2026-01-01', 'test', 6, NULL),
          ('A-UP-HOST-ALIAS', 'PRJ-TREE-UP', NULL, 'service', 'service-legacy-v1', 'HTTP://OA.JOU.EDU.CN:80/', 'HTTP://OA.JOU.EDU.CN:80/', '2026-01-01', 'test', 7, NULL),
          ('A-UP-TECH', 'PRJ-TREE-UP', NULL, 'technology', 'asset-identity-v1', 'nginx', 'nginx old label', '2026-01-01', 'test', 8, NULL);
        INSERT INTO relations
          (id, project_id, from_id, to_id, relation_type, conditions, requires_state, source,
           valid_from_seq, created_at, created_by, created_seq)
        VALUES ('R-UP-1', 'PRJ-TREE-UP', 'A-UP-OLD', 'A-UP-HOST', 'derived_from', '', '', 'test', 1, '2026-01-01', 'test', 1);
        INSERT INTO projects (id, name, created_at, created_by)
        VALUES ('PRJ-TREE-AMB', '资产树歧义项目', '2026-01-01', 'test');
        INSERT INTO assets
          (id, project_id, parent_asset_id, asset_type, canonicalization_version, canonical_key, original_input,
           created_at, created_by, created_seq, merged_into)
        VALUES
          ('A-AMB-H1', 'PRJ-TREE-AMB', NULL, 'host', 'D2-v1', 'http://one.test', 'http://one.test', '2026-01-01', 'test', 1, NULL),
          ('A-AMB-H2', 'PRJ-TREE-AMB', NULL, 'host', 'D2-v1', 'http://two.test', 'http://two.test', '2026-01-01', 'test', 2, NULL),
          ('A-AMB-P1', 'PRJ-TREE-AMB', 'A-AMB-H1', 'product', 'asset-identity-v1', '产品一', '产品一', '2026-01-01', 'test', 3, NULL),
          ('A-AMB-P2', 'PRJ-TREE-AMB', 'A-AMB-H2', 'product', 'asset-identity-v1', '产品二', '产品二', '2026-01-01', 'test', 4, NULL),
          ('A-AMB-ENTRY', 'PRJ-TREE-AMB', NULL, 'entry', 'asset-identity-v1', '/login', '/login', '2026-01-01', 'test', 5, NULL);
        INSERT INTO projects (id, name, created_at, created_by)
        VALUES ('PRJ-TREE-NUM', '数字产品名', '2026-01-01', 'test');
        INSERT INTO assets
          (id, project_id, parent_asset_id, asset_type, canonicalization_version, canonical_key, original_input,
           created_at, created_by, created_seq, merged_into)
        VALUES
          ('A-NUM-HOST', 'PRJ-TREE-NUM', NULL, 'host', 'D2-v1', 'http://numbers.test', 'http://numbers.test', '2026-01-01', 'test', 1, NULL),
          ('A-NUM-PRODUCT', 'PRJ-TREE-NUM', NULL, 'product', 'legacy-v1', 'Office 365', 'Office 365', '2026-01-01', 'test', 2, NULL);
      `);
    } finally {
      legacy.close();
    }

    const upgraded = await openDatabase({ file });
    try {
      const db = upgraded.db;
      assert.equal(db.prepare("SELECT merged_into FROM assets WHERE id = 'A-UP-OLD'").get().merged_into, "A-UP-KEEP");
      assert.equal(db.prepare("SELECT merged_into FROM assets WHERE id = 'A-UP-HOST-ALIAS'").get().merged_into, "A-UP-HOST");
      assert.equal(db.prepare("SELECT merged_into FROM assets WHERE id = 'A-UP-TECH'").get().merged_into, "A-UP-COMP");
      assert.equal(db.prepare("SELECT asset_type, canonical_key, canonicalization_version FROM assets WHERE id = 'A-UP-HOST'").get().canonicalization_version,
        "service-identity-v1");
      assert.equal(db.prepare("SELECT parent_asset_id FROM assets WHERE id = 'A-UP-KEEP'").get().parent_asset_id, "A-UP-HOST");
      assert.equal(db.prepare("SELECT parent_asset_id FROM assets WHERE id = 'A-UP-VERSION'").get().parent_asset_id, "A-UP-KEEP");
      assert.equal(db.prepare("SELECT parent_asset_id FROM assets WHERE id = 'A-UP-ENTRY'").get().parent_asset_id, "A-UP-KEEP");
      const component = db.prepare("SELECT parent_asset_id, asset_type FROM assets WHERE id = 'A-UP-COMP'").get();
      assert.equal(component.parent_asset_id, "A-UP-KEEP");
      assert.equal(component.asset_type, "component");
      assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM assets WHERE project_id = 'PRJ-TREE-UP'
        AND parent_asset_id = 'A-UP-KEEP' AND asset_type = 'version' AND canonical_key = '2015' AND merged_into IS NULL`)
        .get().count, 1);
      assert.equal(db.prepare("SELECT fact_value FROM asset_facts WHERE asset_id = 'A-UP-OLD' AND fact_kind = 'legacy_identity'").get().fact_value,
        "Tongda2000 MYOA 2015");
      assert.equal(db.prepare("SELECT status FROM asset_tree_migration WHERE asset_id = 'A-UP-OLD'").get().status, "merged");
      assert.equal(db.prepare("SELECT parent_asset_id FROM assets WHERE id = 'A-AMB-ENTRY'").get().parent_asset_id, null,
        "父节点不唯一时不做自动猜测");
      const review = db.prepare("SELECT status, candidate_ids FROM asset_tree_migration WHERE asset_id = 'A-AMB-ENTRY'").get();
      assert.equal(review.status, "review");
      assert.equal(JSON.parse(review.candidate_ids).length, 2);
      const numberedProduct = db.prepare("SELECT canonical_key, parent_asset_id FROM assets WHERE id = 'A-NUM-PRODUCT'").get();
      assert.equal(numberedProduct.canonical_key, "Office 365", "不把产品名中的裸数字猜成版本号");
      assert.equal(numberedProduct.parent_asset_id, "A-NUM-HOST");
      assert.equal(db.prepare("SELECT COUNT(*) AS count FROM assets WHERE project_id = 'PRJ-TREE-NUM' AND asset_type = 'version'").get().count, 0);
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      upgraded.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("并发 openDatabase 同一新库：单飞返回同一受控句柄，迁移只应用一次", async () => {
  const dir = makeTempDir("sorne-db-race-");
  const file = join(dir, "state", "sorne.sqlite");
  const latestVersion = (await listMigrations()).at(-1).version;
  const [a, b] = await Promise.all([openDatabase({ file }), openDatabase({ file })]);
  try {
    // 同进程内同文件共享同一句柄（单一串行写队列）；跨进程由 BEGIN IMMEDIATE
    // + 事务内版本复查兜底（lib/db.mjs）。
    assert.equal(a, b);
    assert.equal(a.schemaVersion, latestVersion);
    assert.equal(await a.migrate(), latestVersion);
  } finally {
    a.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runSerial：串行短事务提交与回滚", async () => {
  const dir = makeTempDir("sorne-db-txn-");
  const store = await openDatabase({ file: join(dir, "state", "sorne.sqlite") });
  try {
    await store.runSerial((db) => {
      db.prepare(
        "INSERT INTO projects (id, name, created_at, created_by) VALUES (?, ?, ?, ?)",
      ).run("PRJ-T1", "冒烟项目", new Date().toISOString(), "smoke");
    });
    const row = store.db.prepare("SELECT name FROM projects WHERE id = ?").get("PRJ-T1");
    assert.equal(row.name, "冒烟项目");

    await assert.rejects(
      () =>
        store.runSerial((db) => {
          db.prepare(
            "INSERT INTO projects (id, name, created_at, created_by) VALUES (?, ?, ?, ?)",
          ).run("PRJ-T2", "回滚项目", new Date().toISOString(), "smoke");
          throw new Error("故意失败");
        }),
      /故意失败/,
    );
    const gone = store.db.prepare("SELECT COUNT(*) AS c FROM projects WHERE id = ?").get("PRJ-T2");
    assert.equal(gone.c, 0, "回滚后不应留下半截写入");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ── 全新空库一次性迁移到最新版的冒烟（版本动态取自迁移目录，新增迁移不再需要改本测试） ── */

test("全新空库冒烟：迁移链连续无缺号、一次性迁移到最新版且可重复迁移", async () => {
  const dir = makeTempDir("sorne-db-fresh-");
  const store = await openDatabase({ file: join(dir, "state", "sorne.sqlite") });
  try {
    // 迁移链连续无缺号（Sorne 基线 0001–0014；0015 起为原生改造新增段）。
    const migrations = await listMigrations();
    const latest = migrations[migrations.length - 1].version;
    assert.deepEqual(
      migrations.map((m) => m.version),
      Array.from({ length: latest }, (_, i) => i + 1),
      "迁移版本必须从 1 连续到最新版（缺号即失败）",
    );
    // 全新空库直接迁移到最新版
    assert.equal(store.schemaVersion, latest);
    const applied = store.db.prepare("SELECT version FROM schema_version ORDER BY version").all();
    assert.deepEqual(applied.map((r) => r.version), migrations.map((m) => m.version));
    // 幂等：再次 migrate 停在最新版，不重复应用
    assert.equal(await store.migrate(), latest);
    const reapplied = store.db.prepare("SELECT COUNT(*) AS c FROM schema_version").get();
    assert.equal(reapplied.c, latest);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
