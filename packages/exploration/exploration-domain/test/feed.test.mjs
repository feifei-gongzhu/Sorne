/**
 * T20/T21 —— 主群投影：outbox → 卡片、幂等重投、游标分页、阅读位置。
 *
 * 覆盖（报告 §8.4、§9.1、§9.4、§10）：
 *   - 业务事件经 outbox 投影成卡片，feed_seq 群内单调；
 *   - 同一事件重复投影不产生第二张卡（来源唯一键），游标照常推进；
 *   - 卡片 links 指向业务记录（消息/意图/运行）；
 *   - 游标分页与过滤空结果的扫描边界推进；
 *   - 用户阅读位置与投影进度独立（只前进不回退）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

import { createProject } from "../lib/store/record-service.mjs";
import { createUserMessage } from "../lib/store/messages.mjs";
import {
  markFeedRead,
  projectFeed,
  readFeed,
  readFeedCursor,
  readFeedReadPosition,
} from "../lib/store/feed.mjs";
import { makeTempDir } from "./helpers.mjs";

const logger = { info: () => {}, warn: () => {}, error: () => {} };

async function setup(t) {
  const dir = makeTempDir("sorne-feed-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pctx = { dataDir: dir, logger };
  const { project } = await createProject(pctx, { actor: "t20", name: "T20 主群", scopeRules: { deny: [] } });
  return { pctx, project };
}

test("投影：用户消息 → 卡片；重复投影幂等；links 指向业务记录", async (t) => {
  const { pctx, project } = await setup(t);
  const first = await createUserMessage(pctx, { projectId: project.id, actor: "user", content: "目标一" });
  const second = await createUserMessage(pctx, { projectId: project.id, actor: "user", content: "目标二" });

  const round1 = await projectFeed(pctx, { projectId: project.id });
  // 建项目时带 scopeRules 会发 scope.revised：首轮共 1 条范围事件 + 2 条用户消息。
  assert.equal(round1.projected, 3, `首轮应投出三条（实际 ${round1.projected}）`);
  assert.equal(round1.skipped, 0);
  assert.equal(round1.entries[0].feed_seq, 1);
  assert.equal(round1.entries[0].kind, "scope.revised");
  assert.equal(round1.entries[1].kind, "user.message");

  const page = await readFeed(pctx, { projectId: project.id, kinds: ["user.message"] });
  assert.equal(page.entries.length, 2);
  const ids = page.entries.flatMap((entry) => entry.links.map((link) => link.id));
  assert.ok(ids.includes(first.message.id));
  assert.ok(ids.includes(second.message.id));
  assert.ok(page.entries.every((entry) => entry.important === true), "用户消息默认重要");
  // 卡片自包含：投影补齐消息正文（事件载荷本身只有 message_id）。
  assert.equal(page.entries[0].payload.content, "目标一");
  assert.equal(page.entries[1].payload.content, "目标二");

  // 重复投影：不产生新卡，但游标不回退。
  const round2 = await projectFeed(pctx, { projectId: project.id });
  assert.equal(round2.projected, 0);
  const again = await readFeed(pctx, { projectId: project.id, kinds: ["user.message"] });
  assert.equal(again.entries.length, 2, "重复投递不得重复成卡");
  const cursor = await readFeedCursor(pctx, { projectId: project.id });
  assert.equal(cursor.cursor, round1.cursor);
});

test("分页与过滤：has_more/next_cursor；空结果仍推进扫描边界", async (t) => {
  const { pctx, project } = await setup(t);
  for (let i = 1; i <= 3; i += 1) {
    await createUserMessage(pctx, { projectId: project.id, actor: "user", content: `消息 ${i}` });
  }
  await projectFeed(pctx, { projectId: project.id });

  const page1 = await readFeed(pctx, { projectId: project.id, limit: 2 });
  assert.equal(page1.entries.length, 2);
  assert.equal(page1.has_more, true);
  assert.equal(page1.next_cursor, 2);

  const page2 = await readFeed(pctx, { projectId: project.id, after: page1.next_cursor, limit: 2 });
  assert.equal(page2.entries.length, 2);
  assert.equal(page2.has_more, false);
  assert.equal(page2.next_cursor, null);

  // 过滤无命中：扫描边界推进到高水位，避免反复读同一段。
  const empty = await readFeed(pctx, { projectId: project.id, after: 0, kinds: ["verification.result"] });
  assert.equal(empty.entries.length, 0);
  assert.equal(empty.scanned_through, 4, `空结果应推进到高水位（实际 ${empty.scanned_through}）`);

  // 时间范围过滤：since 在未来 → 无命中且扫描边界推进；until 在未来 → 全部命中。
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const none = await readFeed(pctx, { projectId: project.id, since: future });
  assert.equal(none.entries.length, 0);
  const all = await readFeed(pctx, { projectId: project.id, until: future });
  assert.equal(all.entries.length, 4, `until 未来应命中全部：${all.entries.length}`);

  // importantOnly 过滤：用户消息全部重要。
  const important = await readFeed(pctx, { projectId: project.id, importantOnly: true });
  assert.equal(important.entries.length, 3);
});

test("阅读位置：只前进不回退；未读数与投影进度独立", async (t) => {
  const { pctx, project } = await setup(t);
  await createUserMessage(pctx, { projectId: project.id, actor: "user", content: "a" });
  await createUserMessage(pctx, { projectId: project.id, actor: "user", content: "b" });
  await projectFeed(pctx, { projectId: project.id });

  const before = await readFeedReadPosition(pctx, { userId: "user-1", projectId: project.id });
  assert.equal(before.high_watermark, 3);
  assert.equal(before.unread, 3);

  const read = await markFeedRead(pctx, { userId: "user-1", projectId: project.id, seq: 1 });
  assert.equal(read.last_read_seq, 1);

  const mid = await readFeedReadPosition(pctx, { userId: "user-1", projectId: project.id });
  assert.equal(mid.unread, 2);

  // 回退请求不生效（只前进）。
  await markFeedRead(pctx, { userId: "user-1", projectId: project.id, seq: 0 });
  const after = await readFeedReadPosition(pctx, { userId: "user-1", projectId: project.id });
  assert.equal(after.last_read_seq, 1);

  // 另一个用户的位置独立。
  const other = await readFeedReadPosition(pctx, { userId: "user-2", projectId: project.id });
  assert.equal(other.unread, 3);
});

test("tail 取最近一页且 has_more=false；before 用于向更早翻页", async (t) => {
  const { pctx, project } = await setup(t);
  // 造 120 条消息 → 120 张卡片
  for (let i = 1; i <= 120; i += 1) {
    await createUserMessage(pctx, { projectId: project.id, actor: "user", content: `目标 ${i}` });
  }
  await projectFeed(pctx, { projectId: project.id, limit: 2000 });

  // tail：最近 20 条，倒序取再翻正 → 末条是最高 seq，has_more 恒 false
  const tailPage = await readFeed(pctx, { projectId: project.id, limit: 20, tail: true });
  assert.equal(tailPage.entries.length, 20);
  assert.equal(tailPage.has_more, false, "tail 是一次性快照，不应要求客户端继续爬历史");
  const tailSeqs = tailPage.entries.map((entry) => entry.feed_seq);
  assert.deepEqual([...tailSeqs].sort((a, b) => a - b), tailSeqs, "tail 返回按 seq 升序排列");
  // 最近一页的末条应接近高水位：再拉一次 after=末条 不会有新条目
  const afterTail = await readFeed(pctx, { projectId: project.id, after: tailPage.scanned_through, limit: 20 });
  assert.equal(afterTail.entries.length, 0, "tail 之后不应还有未读条目");

  // before：从最近一页的第一条往前翻，拿到紧邻的更早一段
  const olderPage = await readFeed(pctx, {
    projectId: project.id, limit: 20, before: tailSeqs[0], after: tailPage.scanned_through,
  });
  assert.equal(olderPage.entries.length, 20);
  assert.ok(
    olderPage.entries.every((entry) => entry.feed_seq < tailSeqs[0]),
    "before 只返回严格更早的条目",
  );
  const olderSeqs = olderPage.entries.map((entry) => entry.feed_seq);
  assert.deepEqual([...olderSeqs].sort((a, b) => a - b), olderSeqs, "before 返回同样按 seq 升序");
  // 边界：相邻两页不能重叠
  assert.ok(olderSeqs[olderSeqs.length - 1] < tailSeqs[0], "两页之间不得重复");
  // increment 游标不被 before 拖动（否则下一轮轮询会重放历史）
  assert.equal(olderPage.scanned_through, tailPage.scanned_through);
})

test("角色过滤按 kind 推断：author_role 为 NULL 的 decision.recorded 归 planner", async (t) => {
  const { pctx, project } = await setup(t)
  // 造一条 planner 决策（author_role 为空）与一条 worker 观察
  await createUserMessage(pctx, { projectId: project.id, actor: "user", content: "目标" })
  await projectFeed(pctx, { projectId: project.id, limit: 100 })

  const store = await (await import("../lib/store/record-service.mjs")).getStore(pctx)
  const now = new Date().toISOString()
  await store.runSerial((db) => {
    const channel = db.prepare("SELECT id FROM project_channels WHERE project_id = ?").get(project.id)
    const insert = db.prepare(
      `INSERT INTO feed_entries (id, channel_id, project_id, feed_seq, kind, author_role, author_actor_id,
         source_namespace, source_id, source_revision, occurred_at, recorded_at, payload)
       VALUES (?, ?, ?, ?, ?, NULL, NULL, 'test', ?, 1, ?, ?, ?)`)
    insert.run("FE-PLAN-1", channel.id, project.id, 9001, "decision.recorded", "src-p", now, now, JSON.stringify({ rationale: "决定 A" }))
    insert.run("FE-OBS-1", channel.id, project.id, 9002, "observation.appended", "src-o", now, now, JSON.stringify({ statement: "观察 B" }))
    db.prepare("UPDATE feed_entries SET author_role = 'worker' WHERE id = 'FE-OBS-1'").run()
  })

  const plannerPage = await readFeed(pctx, { projectId: project.id, limit: 50, role: "planner", tail: true })
  assert.deepEqual(plannerPage.entries.map((entry) => entry.id), ["FE-PLAN-1"], "仅规划应命中 author_role 为空的决策")

  const workerPage = await readFeed(pctx, { projectId: project.id, limit: 50, role: "worker", tail: true })
  assert.deepEqual(workerPage.entries.map((entry) => entry.id), ["FE-OBS-1"], "仅执行应命中 worker 观察")

  const mainPage = await readFeed(pctx, { projectId: project.id, limit: 50, role: "main", tail: true })
  assert.equal(mainPage.entries.length, 0, "没有 message.handled 时主控应为空")
})

test("处置状态变更：只投影 lifecycle 事件，并带上 V- 卡片链接", async (t) => {
  const { pctx, project } = await setup(t)
  // 主群由投影懒建：先跑一轮让 project_channels 就位，再写事件。
  await projectFeed(pctx, { projectId: project.id })
  const store = await (await import("../lib/store/record-service.mjs")).getStore(pctx)
  const now = new Date().toISOString()
  const vulnId = "V-FEED-1"
  await store.runSerial((db) => {
    db.prepare(`INSERT INTO vulnerabilities
      (id, project_id, category, status, review, lifecycle, location, impact, claim_revision,
       evidence_revision, state_version, created_at, created_by, created_seq, updated_seq)
      VALUES (?, ?, 'idor', 'confirmed', 'clear', 'pending', '/x', '越权读取', 1, 1, 1, ?, 'test', 9000, 9000)`)
      .run(vulnId, project.id, now)
    // 同一次提交里两个事件：review 变更（不该投影）+ lifecycle 变更（该投影）
    const insert = db.prepare(`INSERT INTO outbox
      (event_id, project_id, commit_seq, event_index, event_type, subject_ids, changed_fields,
       cause_refs, producer_id, schema_version, payload, delivery_status, delivery_attempts, created_at)
      VALUES (?, ?, ?, ?, 'vulnerability.state_changed', ?, ?, '[]', 'test', 1, ?, 'pending', 0, ?)`)
    insert.run("EVT-FEED-REVIEW", project.id, 90001, 1, JSON.stringify([vulnId]),
      JSON.stringify(["review"]), JSON.stringify({ vulnerability_id: vulnId, review_to: "clear" }), now)
    insert.run("EVT-FEED-LIFECYCLE", project.id, 90002, 1, JSON.stringify([vulnId]),
      JSON.stringify(["lifecycle"]), JSON.stringify({ vulnerability_id: vulnId, lifecycle_to: "fixed" }), now)
  })

  const round = await projectFeed(pctx, { projectId: project.id })
  const lifecycleEntries = round.entries.filter((entry) => entry.kind === "vulnerability.lifecycle")
  assert.equal(lifecycleEntries.length, 1, "只有 lifecycle 变更应成卡，review 变更不刷屏")
  assert.equal(round.skipped, 1, "被筛掉的 review 事件计入 skipped")

  const page = await readFeed(pctx, { projectId: project.id, kinds: ["vulnerability.lifecycle"], tail: true })
  assert.equal(page.entries.length, 1)
  const links = page.entries[0].links ?? []
  assert.ok(links.some((link) => link.kind === "vulnerability" && link.id === vulnId),
    "卡片必须带 vulnerability 链接，否则前端点不开详情")
})

test("资产发现：asset.discovered 投影成 asset.discovered 卡片而非 system.event", async (t) => {
  const { pctx, project } = await setup(t)
  await projectFeed(pctx, { projectId: project.id })
  const store = await (await import("../lib/store/record-service.mjs")).getStore(pctx)
  const now = new Date().toISOString()
  await store.runSerial((db) => {
    db.prepare(`INSERT INTO outbox
      (event_id, project_id, commit_seq, event_index, event_type, subject_ids, changed_fields,
       cause_refs, producer_id, schema_version, payload, delivery_status, delivery_attempts, created_at)
      VALUES ('EVT-FEED-ASSET', ?, 91001, 1, 'asset.discovered', '["A-TEST-1"]', '[]', '[]',
              'worker', 1, ?, 'pending', 0, ?)`)
      .run(project.id, JSON.stringify({ asset_id: "A-TEST-1", asset_type: "component", canonical_key: "Yii2 framework" }), now)
  })

  const round = await projectFeed(pctx, { projectId: project.id })
  assert.equal(round.entries.filter((item) => item.kind === "system.event").length, 0,
    "资产事件不能退化成 system.event")
  // links 由 readFeed 组装（projectFeed 的返回值不带），所以这里重读一次。
  const page = await readFeed(pctx, { projectId: project.id, kinds: ["asset.discovered"], tail: true })
  assert.equal(page.entries.length, 1)
  const links = page.entries[0].links ?? []
  assert.ok(links.some((link) => link.kind === "asset" && link.id === "A-TEST-1"),
    "卡片要带资产链接，前端才能跳到资产详情")
})
