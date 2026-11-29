/**
 * v1.3 项目管理：暂停/恢复/停止、归档/取消归档、需求新版本、结果页、删除与文件清理重试。
 *
 * 覆盖新 HTTP 面；跨项目草稿/详情隔离属界面行为，由 v1.3 验收文档的真实双项目
 * 走查记录，不在本用例内伪造。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { boot } from "@deepseek-ai/dsh-app-boot";
import { handleExplorationRequest } from "../lib/http.mjs";

import { makeTempDir, removeTempDir } from "./helpers.mjs";

const PROOF_CONFIG = fileURLToPath(new URL("./profile/proof.patch.yml", import.meta.url));

async function invoke(service, method, path, { query = {}, body = {} } = {}) {
  return handleExplorationRequest({
    service,
    api: service.api,
    method,
    pathname: `/api/exploration${path}`,
    query: new URLSearchParams(query),
    body,
  });
}

test("项目管理：生命周期、归档、需求版本、结果页、删除与文件重试", async (t) => {
  const home = makeTempDir("exploration-pm-home-");
  t.after(() => removeTempDir(home));
  process.env.DSH_HOME = home;

  const ctx = await boot("exploration-pm", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", { name: "exploration-pm", dir: join(home, "profiles", "exploration-pm"), home, cwd: process.cwd() });
  });

  try {
    const service = ctx.exploration;
    const { project, requirement } = await service.domain.createProject({
      actor: "pm-1",
      name: "项目管理",
      requirement: { goal: "验证生命周期", scope: "仅测试项目", deliverables: "状态与版本" },
      scopeRules: { deny: [] },
    });

    /* 建项校验：HTTP 建项必须三字段齐全 */
    const badCreate = await invoke(service, "POST", "/projects", {
      body: { name: "缺字段", goal: "只有目标" },
    });
    assert.equal(badCreate.status, 400, `缺范围/交付应拒绝：${JSON.stringify(badCreate.body)}`);

    /* C03 幂等建项：同 requestId 重试返回同一项目 */
    const payload = {
      name: "幂等建项",
      goal: "验证超时重试",
      scope: "测试",
      deliverables: "同一项目",
      requestId: "pm-create-1",
    };
    const first = await invoke(service, "POST", "/projects", { body: payload });
    assert.equal(first.status, 201);
    const replay = await invoke(service, "POST", "/projects", { body: payload });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.idempotent, true);
    assert.equal(replay.body.project.id, first.body.project.id);
    await invoke(service, "DELETE", `/projects/${first.body.project.id}`, { query: { confirm: "delete" } });

    /* M01 改名：同一项目记录，侧栏/页头共用 */
    const renamed = await invoke(service, "PATCH", `/projects/${project.id}`, { body: { name: "项目管理（改名）" } });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    assert.equal(renamed.body.project.name, "项目管理（改名）");
    const listedAfterRename = await invoke(service, "GET", "/projects");
    assert.equal(listedAfterRename.body.projects.find((row) => row.id === project.id)?.name, "项目管理（改名）");

    /* W01 Worker 名单独立接口：无 Attempt 时为空数组，结构固定 */
    const workers = await invoke(service, "GET", `/projects/${project.id}/workers`);
    assert.equal(workers.status, 200);
    assert.deepEqual(workers.body.workers, []);

    /* 授权范围：保存新版本并可读回（Worker 访问目标的前置） */
    const scoped = await invoke(service, "POST", `/projects/${project.id}/scope`, {
      body: { allow: ["http://oa.example.test/*"], deny: [], pending: [], summary: "测试范围" },
    });
    assert.equal(scoped.status, 201, JSON.stringify(scoped.body));
    const scopeState = await invoke(service, "GET", `/projects/${project.id}/scope`);
    assert.equal(scopeState.status, 200);
    assert.deepEqual(scopeState.body.current.rules.allow, ["http://oa.example.test/*"]);

    /* 生命周期：pause → resume → stop */
    const paused = await invoke(service, "PATCH", `/projects/${project.id}/lifecycle`, { body: { action: "pause" } });
    assert.equal(paused.status, 200, JSON.stringify(paused.body));
    assert.equal(paused.body.project.status, "paused");
    const resumed = await invoke(service, "PATCH", `/projects/${project.id}/lifecycle`, { body: { action: "resume" } });
    assert.equal(resumed.body.project.status, "active");
    const stopped = await invoke(service, "PATCH", `/projects/${project.id}/lifecycle`, { body: { action: "stop" } });
    assert.equal(stopped.body.project.status, "stopped");

    /* 归档：默认列表隐藏、归档视图可见、取消归档恢复 stopped */
    const archived = await invoke(service, "PATCH", `/projects/${project.id}/lifecycle`, { body: { action: "archive" } });
    assert.equal(archived.status, 200, JSON.stringify(archived.body));
    assert.ok(archived.body.project.archived_at);
    const activeList = await invoke(service, "GET", "/projects");
    assert.ok(!activeList.body.projects.some((row) => row.id === project.id), "默认列表不应出现归档项目");
    const archivedList = await invoke(service, "GET", "/projects", { query: { archived: "1" } });
    assert.ok(archivedList.body.projects.some((row) => row.id === project.id), "归档视图应包含项目");
    const unarchived = await invoke(service, "PATCH", `/projects/${project.id}/lifecycle`, { body: { action: "unarchive" } });
    assert.equal(unarchived.body.project.archived_at, null);
    assert.equal(unarchived.body.project.status, "stopped");

    /* 需求修订：新版本；项目当前目标同步；旧任务版本不受影响（此处仅验证版本链） */
    const revised = await invoke(service, "POST", `/projects/${project.id}/requirements`, {
      body: { goal: "修订后的目标", scope: "修订后的范围", deliverables: "修订后的交付" },
    });
    assert.equal(revised.status, 201, JSON.stringify(revised.body));
    assert.equal(revised.body.requirement.version, 2);
    assert.notEqual(revised.body.requirement.id, requirement.id);
    const detail = await invoke(service, "GET", `/projects/${project.id}`);
    assert.equal(detail.body.requirement.id, revised.body.requirement.id);
    assert.equal(detail.body.requirement.goal, "修订后的目标");
    const versions = await invoke(service, "GET", `/projects/${project.id}/requirements`);
    assert.equal(versions.body.requirements.length, 2);
    assert.deepEqual(versions.body.requirements.map((row) => row.version), [1, 2]);

    /* 结果页：空项目也有完整结构与计数 */
    const results = await invoke(service, "GET", `/projects/${project.id}/results`);
    assert.equal(results.status, 200);
    assert.equal(results.body.project.id, project.id);
    assert.equal(results.body.summary.intents, 0);
    assert.deepEqual(results.body.deliverables.observations, []);
    assert.deepEqual(results.body.open_items, []);
    assert.deepEqual(results.body.vulnerabilities, []);
    assert.equal(results.body.vulnerability_page.total, 0);

    /* 漏洞列表只包含本项目已确认的台账，复核状态与分页独立。 */
    const other = await service.domain.createProject({
      actor: "pm-1", name: "其他项目", requirement: { goal: "隔离", scope: "测试", deliverables: "结果" }, scopeRules: { deny: [] },
    });
    const fixtureStore = await service.ready;
    await fixtureStore.runSerial((db) => {
      const insert = db.prepare(`INSERT INTO vulnerabilities
        (id, project_id, category, status, review, created_at, created_by, created_seq)
        VALUES (?, ?, 'fixture', ?, ?, ?, 'pm-test', ?)`);
      const now = new Date().toISOString();
      for (let i = 0; i < 51; i++) insert.run(`V-FIX-${i}`, project.id, "confirmed", "clear", now, 10000 + i);
      insert.run("V-ATTENTION", project.id, "confirmed", "pending", now, 10100);
      insert.run("V-SUSPECTED", project.id, "suspected", "clear", now, 10101);
      insert.run("V-OTHER", other.project.id, "confirmed", "clear", now, 10102);
    });
    const confirmed = await invoke(service, "GET", `/projects/${project.id}/results`);
    // 新语义：confirmed 不再按 review 过滤 → 51 clear + 1 pending = 52
    assert.equal(confirmed.body.vulnerability_page.total, 52);
    assert.equal(confirmed.body.vulnerabilities.length, 50);
    assert.equal(confirmed.body.vulnerability_page.has_more, true);
    const next = await invoke(service, "GET", `/projects/${project.id}/results`, {
      query: { vulnerability_cursor: confirmed.body.vulnerability_page.next_cursor },
    });
    assert.equal(next.body.vulnerabilities.length, 2);
    assert.equal(next.body.vulnerability_page.has_more, false);
    // 排序改为「严重度优先 + 时间倒序」：V-ATTENTION 是 medium 且创建最晚，
    // 因此会落在第一页（这是预期，不是泄漏）；suspected 和跨项目记录仍必须排除。
    assert.ok(!confirmed.body.vulnerabilities.some((v) => ["V-SUSPECTED", "V-OTHER"].includes(v.id)));
    // 第一页应按严重度非降序：所有 medium 之后才可能出现 low。
    const ranks = { critical: 0, high: 1, medium: 2, low: 3 };
    const pageRanks = confirmed.body.vulnerabilities.map((v) => ranks[v.severity] ?? 2);
    assert.deepEqual(pageRanks, [...pageRanks].sort((a, b) => a - b), "结果页应按严重度升序排列");
    const attention = await invoke(service, "GET", `/projects/${project.id}/results`, { query: { review: "attention" } });
    assert.deepEqual(attention.body.vulnerabilities.map((v) => v.id), ["V-ATTENTION"]);
    const invalidReview = await invoke(service, "GET", `/projects/${project.id}/results`, { query: { review: "all" } });
    assert.equal(invalidReview.status, 400);

    /* 执行并发上限：用户直连修订，非法值拒绝 */
    const limitBad = await invoke(service, "PATCH", `/projects/${project.id}/policy`, {
      body: { maxActiveAttempts: 0 },
    });
    assert.equal(limitBad.status, 400);
    const limitSet = await invoke(service, "PATCH", `/projects/${project.id}/policy`, {
      body: { maxActiveAttempts: 6 },
    });
    assert.equal(limitSet.status, 200, JSON.stringify(limitSet.body));
    assert.equal(limitSet.body.max_active_attempts, 6);
    assert.equal(limitSet.body.changed, true);
    const limitRepeat = await invoke(service, "PATCH", `/projects/${project.id}/policy`, {
      body: { maxActiveAttempts: 6 },
    });
    assert.equal(limitRepeat.body.changed, false, "同值重复修订应幂等");

    /* 人工复核：pending → clear；重复调用幂等；非 confirmed 拒绝；非法值 400 */
    const reviewSet = await invoke(service, "PATCH", `/vulnerabilities/V-ATTENTION/review`, {
      body: { project: project.id, review: "clear" },
    });
    assert.equal(reviewSet.status, 200, JSON.stringify(reviewSet.body));
    assert.equal(reviewSet.body.review, "clear");
    assert.equal(reviewSet.body.previous, "pending");
    assert.equal(reviewSet.body.changed, true);
    const reviewRepeat = await invoke(service, "PATCH", `/vulnerabilities/V-ATTENTION/review`, {
      body: { project: project.id, review: "clear" },
    });
    assert.equal(reviewRepeat.body.changed, false, "同值复核应幂等");
    const afterReview = await invoke(service, "GET", `/projects/${project.id}/results`, { query: { review: "attention" } });
    assert.equal(afterReview.body.vulnerabilities.length, 0, "复核后应离开待复核列表");
    const reviewBad = await invoke(service, "PATCH", `/vulnerabilities/V-ATTENTION/review`, {
      body: { project: project.id, review: "bogus" },
    });
    assert.equal(reviewBad.status, 400);
    const reviewSuspected = await invoke(service, "PATCH", `/vulnerabilities/V-SUSPECTED/review`, {
      body: { project: project.id, review: "clear" },
    });
    assert.equal(reviewSuspected.status, 409, "非 confirmed 漏洞不接受复核标记（PRECONDITION_INVALID → 409）");

    /* 发现链路：默认只给最短路径；两条分支汇入同一漏洞时不应把旁支也画进来 */
    await fixtureStore.runSerial((db) => {
      const now = new Date().toISOString();
      const insertObs = db.prepare(
        `INSERT INTO observations (id, project_id, statement, created_at, created_by, created_seq)
         VALUES (?, ?, ?, ?, 'pm-test', ?)`);
      insertObs.run("O-L1", project.id, "起点观察", now, 9001);
      insertObs.run("O-L2", project.id, "中间观察", now, 9002);
      insertObs.run("O-L3", project.id, "旁支观察", now, 9003);
      const insertRel = db.prepare(
        `INSERT INTO relations (id, project_id, from_id, to_id, relation_type, conditions, source, valid_from_seq, created_at, created_by, created_seq)
         VALUES (?, ?, ?, ?, ?, '', 'plan', 1, ?, 'pm-test', ?)`);
      // 长链 O-L1 → O-L2 → V-ATTENTION（2 跳）；短链 O-L3 → V-ATTENTION（1 跳）
      insertRel.run("R-L1", project.id, "O-L1", "O-L2", "supports", now, 9010);
      insertRel.run("R-L2", project.id, "O-L2", "V-ATTENTION", "supports", now, 9011);
      insertRel.run("R-L3", project.id, "O-L3", "V-ATTENTION", "supports", now, 9012);
    });
    const pathLineage = await invoke(service, "GET", `/vulnerabilities/V-ATTENTION/lineage`, { query: { project: project.id } });
    assert.equal(pathLineage.status, 200, JSON.stringify(pathLineage.body));
    assert.equal(pathLineage.body.mode, "path");
    // 最长发现链是 2 跳的 O-L1 → O-L2 → V；单跳旁支 O-L3 → V 不应覆盖更完整的发现链
    const pathIds = pathLineage.body.nodes.map((n) => n.id);
    assert.deepEqual(pathIds.sort(), ["O-L1", "O-L2", "V-ATTENTION"], `发现路径应优先保留最完整的因果链：${JSON.stringify(pathIds)}`);
    assert.equal(pathLineage.body.total_ancestors, 3, "全量祖先数应如实报告（O-L1/O-L2/O-L3）");
    const fullLineage = await invoke(service, "GET", `/vulnerabilities/V-ATTENTION/lineage`, { query: { project: project.id, mode: "full" } });
    assert.equal(fullLineage.body.mode, "full");
    assert.ok(fullLineage.body.nodes.some((n) => n.id === "O-L3"), "全量模式应包含旁支");
    assert.ok(fullLineage.body.nodes.length >= pathLineage.body.nodes.length, "全量节点数不应少于最短路径");
    const missingLineage = await invoke(service, "GET", `/vulnerabilities/V-NOPE/lineage`, { query: { project: project.id } });
    assert.equal(missingLineage.status, 404);

    /* 证据优先：漏洞同时有 supports 观察与 derived_from 意图时，
       最短路径必须沿证据走（观察 → 漏洞），不能退化成孤立的「意图 → 漏洞」。 */
    await fixtureStore.runSerial((db) => {
      const now = new Date().toISOString();
      db.prepare(`INSERT INTO observations (id, project_id, statement, created_at, created_by, created_seq)
                  VALUES ('O-EV', ?, '证据观察', ?, 'pm-test', 9100)`).run(project.id, now);
      db.prepare(`INSERT INTO intents (id, project_id, question, kind, status, created_at, created_by, created_seq)
                  VALUES ('I-EV', ?, '产出该漏洞的意图', 'investigate', 'resolved', ?, 'pm-test', 9101)`).run(project.id, now);
      const rel = db.prepare(
        `INSERT INTO relations (id, project_id, from_id, to_id, relation_type, conditions, source, valid_from_seq, created_at, created_by, created_seq)
         VALUES (?, ?, ?, ?, ?, '', 'plan', 1, ?, 'pm-test', ?)`);
      // 漏洞同时挂着 1 条证据边和 1 条派生边
      rel.run("R-EV-OBS", project.id, "O-EV", "V-SUSPECTED", "supports", now, 9110);
      rel.run("R-EV-INT", project.id, "I-EV", "V-SUSPECTED", "derived_from", now, 9111);
    });
    const evidenceFirst = await invoke(service, "GET", `/vulnerabilities/V-SUSPECTED/lineage`, { query: { project: project.id } });
    const evidenceIds = evidenceFirst.body.nodes.map((n) => n.id);
    assert.ok(evidenceIds.includes("O-EV"), `最短路径应沿证据边走到观察：${JSON.stringify(evidenceIds)}`);
    assert.ok(!evidenceIds.includes("I-EV"), `有证据边时不应退化成孤立意图：${JSON.stringify(evidenceIds)}`);

    /* 资产合并：source 记 merged_into、子节点迁移、结果页隐藏被合并节点 */
    const store = await service.ready
    await store.runSerial((db) => {
      const now = new Date().toISOString()
      const insert = db.prepare(
        `INSERT INTO assets (id, project_id, parent_asset_id, asset_type, canonicalization_version,
           canonical_key, original_input, created_at, created_by, created_seq)
         VALUES (?, ?, ?, ?, 'v1', ?, ?, ?, 'pm-test', ?)`,
      )
      insert.run("A-T1", project.id, null, "service", "http://t.example", "http://t.example", now, 9001)
      insert.run("A-T2", project.id, null, "service", "http://t.example:80", "http://t.example:80", now, 9002)
      insert.run("A-T3", project.id, "A-T2", "product", "通达OA", "通达OA", now, 9003)
    })
    const merged = await service.domain.mergeAssets({
      projectId: project.id,
      targetId: "A-T1",
      sourceIds: ["A-T2"],
      actor: "pm-test",
    })
    assert.equal(merged.reparented, 1, JSON.stringify(merged))
    const assetRows = await store.runSerial((db) => db
      .prepare("SELECT id, parent_asset_id, merged_into FROM assets WHERE project_id = ? AND id IN ('A-T1','A-T2','A-T3')")
      .all(project.id))
    const byId = new Map(assetRows.map((row) => [row.id, row]))
    assert.equal(byId.get("A-T2").merged_into, "A-T1")
    assert.equal(byId.get("A-T3").parent_asset_id, "A-T1")
    const afterMergeResults = await invoke(service, "GET", `/projects/${project.id}/results`)
    assert.ok(!afterMergeResults.body.assets.some((row) => row.id === "A-T2"), "结果页不应展示被合并节点")

    /* 删除：专用项目；删除后从列表消失；文件清理可重试（幂等） */
    const second = await service.domain.createProject({
      actor: "pm-1", name: "待删除", requirement: { goal: "删除验证", scope: "范围", deliverables: "交付" },
    });
    const refused = await invoke(service, "DELETE", `/projects/${second.project.id}`);
    assert.equal(refused.status, 400, "缺少 confirm=delete 应拒绝");
    const deleted = await invoke(service, "DELETE", `/projects/${second.project.id}`, { query: { confirm: "delete" } });
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    assert.equal(deleted.body.deleted_project_id, second.project.id);
    const afterDelete = await invoke(service, "GET", "/projects");
    assert.ok(!afterDelete.body.projects.some((row) => row.id === second.project.id));
    const purge = await invoke(service, "POST", `/projects/${second.project.id}/purge-files`);
    assert.equal(purge.status, 200);
    assert.equal(purge.body.files_removed, true, "目录已删除时重试清理应成功（幂等）");

    /* 删除不存在的项目 → 404 */
    const missing = await invoke(service, "DELETE", `/projects/${second.project.id}`, { query: { confirm: "delete" } });
    assert.equal(missing.status, 404);
  } finally {
    await ctx.fiber.dispose();
  }
});


test("删除项目：清理无 project_id 的间接外键子表（阅读位置/流式残留/消息链接/回执）", async (t) => {
  const home = makeTempDir("exploration-delete-fk-home-");
  t.after(() => removeTempDir(home));
  process.env.DSH_HOME = home;

  const ctx = await boot("exploration-delete-fk", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", { name: "exploration-delete-fk", dir: join(home, "profiles", "exploration-delete-fk"), home, cwd: process.cwd() });
  });

  try {
    const service = ctx.exploration;
    const { project } = await service.domain.createProject({
      actor: "del-1", name: "外键删除", requirement: { goal: "删除验证", scope: "范围", deliverables: "交付" }, scopeRules: { deny: [] },
    });
    const store = await service.ready;
    const projectId = project.id;

    // 造出四类间接子行（列名以真实 schema 为准）：阅读位置、流式残留、消息链接、消费者回执。
    await store.runSerial((db) => {
      const now = new Date().toISOString();
      // 主群频道按需创建：新建项目未必已有频道，这里显式补一条。
      const channelId = `CHANNEL-${projectId}-main`;
      db.prepare("INSERT OR IGNORE INTO project_channels (id, project_id, kind, created_at) VALUES (?, ?, 'main', ?)")
        .run(channelId, projectId, now);
      db.prepare(`INSERT OR REPLACE INTO feed_read_positions (channel_id, user_id, last_read_seq, updated_at)
                  VALUES (?, 'user', 3, ?)`).run(channelId, now);
      const message = db.prepare("SELECT id FROM messages WHERE project_id = ? LIMIT 1").get(projectId);
      if (message) {
        db.prepare(`INSERT OR REPLACE INTO message_links (message_id, link_kind, ref_id, label)
                    VALUES (?, 'intent', 'I-DEL', 'delete fixture')`).run(message.id);
      }
      const event = db.prepare("SELECT event_id FROM outbox WHERE project_id = ? LIMIT 1").get(projectId);
      if (event) {
        db.prepare(`INSERT OR REPLACE INTO consumer_receipts (consumer_id, subscription_revision, event_id, receipt_kind, boundary, created_at)
                    VALUES ('test-consumer', 1, ?, 'delivered', '{}', ?)`).run(event.event_id, now);
      }
    });

    const deleted = await invoke(service, "DELETE", `/projects/${projectId}`, { query: { confirm: "delete" } });
    assert.equal(deleted.status, 200, `删除应成功：${JSON.stringify(deleted.body)}`);
    assert.equal(deleted.body.deleted.feed_read_positions, 1, "阅读位置应被清理并计数");

    // 全库外键完整性：不允许任何悬空引用。
    const violations = await store.runSerial((db) => db.prepare("PRAGMA foreign_key_check").all());
    assert.deepEqual(violations, [], `删除后不得有外键悬空：${JSON.stringify(violations)}`);

    const leftovers = await store.runSerial((db) => db.prepare(
      "SELECT (SELECT COUNT(*) FROM feed_read_positions) AS read_positions, (SELECT COUNT(*) FROM run_stream_partials) AS partials",
    ).get());
    assert.equal(leftovers.read_positions, 0, "阅读位置应已清空");
    assert.equal(leftovers.partials, 0, "流式残留应已清空");
  } finally {
    await ctx.fiber.dispose();
  }
});

test("建项即开工：四字段需求同时落成首条用户消息，调度器可直接入队", async (t) => {
  const home = makeTempDir("exploration-create-message-home-");
  t.after(() => removeTempDir(home));
  process.env.DSH_HOME = home;

  const ctx = await boot("exploration-create-message", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", { name: "exploration-create-message", dir: join(home, "profiles", "exploration-create-message"), home, cwd: process.cwd() });
  });

  try {
    const service = ctx.exploration;
    const created = await service.domain.createProject({
      actor: "cm-1",
      name: "建项即开工",
      requirement: { goal: "测试 example.test 的登录", scope: "example.test", deliverables: "可复核的报告" },
      scopeRules: { allow: ["example.test"], deny: [] },
    });
    const store = await service.ready;
    const projectId = created.project.id;

    const messages = await store.runSerial((db) => db
      .prepare("SELECT id, direction, status, content, created_seq FROM messages WHERE project_id = ? ORDER BY created_seq")
      .all(projectId));
    assert.equal(messages.length, 1, "建项应生成一条初始用户消息");
    assert.equal(messages[0].direction, "user");
    assert.equal(messages[0].status, "received", "初始消息必须处于待处理状态，调度器才会入队");
    assert.match(messages[0].content, /目标：测试 example\.test 的登录/);
    assert.match(messages[0].content, /范围与约束：example\.test/);
    assert.match(messages[0].content, /交付与验收：可复核的报告/);

    // 调度器 tick 应把这条消息入队为协调待办（无模型时只入队不驱动）。
    const scheduler = service.createScheduler({ ownerId: "cm-runtime", tickMs: 60_000 });
    const ticked = await scheduler.tick();
    const report = ticked.projects.find((entry) => entry.projectId === projectId);
    assert.ok(report.enqueued >= 1, `初始消息应被入队：${JSON.stringify(report)}`);
    const items = await store.runSerial((db) => db
      .prepare("SELECT role, source_kind, status FROM runtime_work_items WHERE project_id = ?").all(projectId));
    assert.ok(items.some((row) => row.role === "planner" && row.source_kind === "user_message"),
      `应有 planner/user_message 待办：${JSON.stringify(items)}`);
    await scheduler.stop();

    // 幂等重试不得重复插入消息。
    const replay = await service.domain.createProject({
      actor: "cm-1",
      name: "建项即开工",
      requirement: { goal: "测试 example.test 的登录", scope: "example.test", deliverables: "可复核的报告" },
      scopeRules: { allow: ["example.test"], deny: [] },
      requestId: "cm-request-1",
    });
    const again = await service.domain.createProject({
      actor: "cm-1",
      name: "建项即开工",
      requirement: { goal: "测试 example.test 的登录", scope: "example.test", deliverables: "可复核的报告" },
      scopeRules: { allow: ["example.test"], deny: [] },
      requestId: "cm-request-1",
    });
    assert.equal(replay.idempotent, false);
    assert.equal(again.idempotent, true);
    assert.equal(again.project.id, replay.project.id);
    const replayMessages = await store.runSerial((db) => db
      .prepare("SELECT COUNT(*) AS c FROM messages WHERE project_id = ?").get(replay.project.id).c);
    assert.equal(replayMessages, 1, "幂等重试不得重复写入初始消息");
  } finally {
    await ctx.fiber.dispose();
  }
});

test("建项自动授权：范围文本里的 URL/域名/IP/CIDR 转成 allow 规则", async (t) => {
  const home = makeTempDir("exploration-auto-scope-home-");
  t.after(() => removeTempDir(home));
  process.env.DSH_HOME = home;

  const ctx = await boot("exploration-auto-scope", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", { name: "exploration-auto-scope", dir: join(home, "profiles", "exploration-auto-scope"), home, cwd: process.cwd() });
  });

  try {
    const service = ctx.exploration;
    const cases = [
      { scope: "http://oa.jou.edu.cn/", expect: ["http://oa.jou.edu.cn/*", "oa.jou.edu.cn"] },
      { scope: "oa.jou.edu.cn", expect: ["oa.jou.edu.cn"] },
      { scope: "http://a.test/ 与 https://10.1.1.5:8443/app，另含 10.0.0.0/24", expect: ["http://a.test/*", "a.test", "https://10.1.1.5:8443/app", "10.0.0.0/24"] },
      { scope: "*.example.com 子域", expect: ["*.example.com"] },
    ];
    for (const [index, item] of cases.entries()) {
      const created = await service.domain.createProject({
        actor: "as-1",
        name: `自动授权 ${index}`,
        requirement: { goal: "授权提取", scope: item.scope, deliverables: "报告" },
      });
      const store = await service.ready;
      const rules = await store.runSerial((db) => {
        const row = db.prepare("SELECT rules FROM scope_revisions WHERE project_id = ? ORDER BY revision DESC LIMIT 1").get(created.project.id);
        return row ? JSON.parse(row.rules) : null;
      });
      assert.ok(rules, `应生成范围版本：${item.scope}`);
      assert.deepEqual(rules.allow, item.expect, `提取结果不符：${item.scope}`);
    }

    // 显式传入的规则优先于文本提取。
    const explicit = await service.domain.createProject({
      actor: "as-1",
      name: "显式优先",
      requirement: { goal: "显式规则", scope: "ignored.example", deliverables: "报告" },
      scopeRules: { allow: ["only.example"], deny: [] },
    });
    const store = await service.ready;
    const explicitRules = await store.runSerial((db) => JSON.parse(
      db.prepare("SELECT rules FROM scope_revisions WHERE project_id = ? ORDER BY revision DESC LIMIT 1").get(explicit.project.id).rules,
    ));
    assert.deepEqual(explicitRules.allow, ["only.example"], "显式 scopeRules 不应被文本提取覆盖");
  } finally {
    await ctx.fiber.dispose();
  }
});
