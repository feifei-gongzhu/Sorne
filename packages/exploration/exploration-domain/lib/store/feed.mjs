/**
 * T20/T21 —— 项目主群投影：outbox 事件 → 主群卡片 → 游标推进。
 *
 * 设计依据（报告 §8.4、§9.1、§9.4、§11.1）：
 *   - 卡片写入与该来源的投影游标推进在**同一个业务事务**内（§8.4）：失败保持原游标，
 *     重复输入返回既有投影；
 *   - 唯一键 = 来源命名空间 + 来源 ID + 卡片类型 + 修订号：同一事件重复投递不产生
 *     第二张卡；
 *   - feed_seq 是群内稳定顺序（与业务 commit_seq/event_index 分开保存，禁止互相替代，
 *     §8.2）；
 *   - 主群投影是重建派生物，可整表重建（§8.4）；业务真值始终在业务表。
 *
 * 投影器只消费 outbox（§9.1 业务写入路径末段），不反向写业务表。
 */
import { createHash } from "node:crypto";

import { apiError } from "../errors.mjs";
import { getStore } from "./record-service.mjs";

const CONSUMER_ID = "project_feed";
const SOURCE_NAMESPACE = "business_outbox";

/** 事件类型 → 卡片类型（未知事件落 system.event，不丢事件）。 */
const KIND_BY_EVENT = Object.freeze({
  "scope.revised": "scope.revised",
  "plan.received": "plan.received",
  "observation.appended": "observation.appended",
  // reporter 写完报告：没有这条映射，reporter 在群聊里只有 run.started/ended
  //（还被白名单过滤掉），表现为「报告 agent 从未触发」。
  "report.published": "report.published",
  // 处置状态变更单独成一种卡片；其它 vulnerability.state_changed（复核态等）
  // 在下面按 changed_fields 筛掉，避免每次复核都刷屏。
  "vulnerability.lifecycle_changed": "vulnerability.lifecycle",
  "message.received": "user.message",
  "message.handled": "message.handled",
  "orchestration.decision_recorded": "decision.recorded",
  "run.started": "run.started",
  "run.ended": "run.ended",
  "run.cancelled": "run.cancelled",
  "run.pending_verification": "run.pending_verification",
  "capture.completed": "evidence.captured",
  "extraction.batch_committed": "extraction.batch",
  "verification.completed": "verification.result",
  "coverage.gap_handled": "coverage.gap_handled",
  "resource.content_changed": "resource.changed",
  "resource_state.changed": "state.changed",
  // 新资产发现：缺这条映射会全部落成 system.event，群聊里只剩一行「系统事件」，
  // 看不出「刚发现了什么资产」。实测一次人工登记（A-0845）即落成 system.event。
  // 注意 relation.added 不映射：它量极大（单项目 5 万+ 条 capture 关联），
  // 投影成卡片会把群聊冲垮。
  "asset.discovered": "asset.discovered",
});

/** 卡片类型的默认可见性（§7.2：默认折叠普通过程，重要节点默认展示）。 */
const IMPORTANT_KINDS = Object.freeze(new Set([
  "user.message", "message.handled", "decision.recorded", "report.published", "run.started",
  "run.pending_verification", "evidence.captured", "extraction.batch",
  "verification.result", "plan.accepted", "coverage.gap_handled",
]));

function kindForEvent(eventType) {
  return KIND_BY_EVENT[eventType] ?? "system.event";
}

function parseJson(text, fallback) {
  if (text === undefined || text === null || text === "") return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

function entryIdFor(channelId, namespace, sourceId, kind, revision) {
  return "FEED-" + createHash("sha256")
    .update(`${channelId}|${namespace}|${sourceId}|${kind}|${revision}`, "utf8")
    .digest("hex")
    .slice(0, 24);
}

function viewEntry(row) {
  return row
    ? {
        id: row.id,
        channel_id: row.channel_id,
        project_id: row.project_id,
        feed_seq: row.feed_seq,
        kind: row.kind,
        author_role: row.author_role,
        author_actor_id: row.author_actor_id,
        source_namespace: row.source_namespace,
        source_id: row.source_id,
        source_revision: row.source_revision,
        occurred_at: row.occurred_at,
        recorded_at: row.recorded_at,
        payload: parseJson(row.payload, {}),
        replaces_id: row.replaces_id,
        important: IMPORTANT_KINDS.has(row.kind),
      }
    : null;
}

function ensureMainChannel(db, projectId, now) {
  const existing = db
    .prepare("SELECT id FROM project_channels WHERE project_id = ? AND kind = 'main'")
    .get(projectId);
  if (existing) return existing.id;
  const id = `CHANNEL-${projectId}-main`;
  db.prepare("INSERT INTO project_channels (id, project_id, kind, created_at) VALUES (?, ?, 'main', ?)")
    .run(id, projectId, now);
  return id;
}

/**
 * 投影一轮：把该项目的 pending outbox 事件转成卡片（幂等）。
 * @returns {{ projected: number, skipped: number, cursor: number, entries: object[] }}
 */
export async function projectFeed(pctx, { projectId, limit = 200, now = null } = {}) {
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const project = db.prepare("SELECT id FROM projects WHERE id = ?").get(projectId);
    if (!project) throw apiError("INVALID_REFERENCE", `项目不存在：${projectId}`, { project_id: projectId });
    const ts = now || new Date().toISOString();
    const channelId = ensureMainChannel(db, projectId, ts);

    const cursorRow = db
      .prepare("SELECT * FROM feed_projection_cursors WHERE consumer_id = ? AND source_namespace = ? AND partition = ?")
      .get(CONSUMER_ID, SOURCE_NAMESPACE, projectId);
    const cursor = cursorRow?.cursor ?? 0;
    if (!cursorRow) {
      db.prepare(
        `INSERT INTO feed_projection_cursors (consumer_id, source_namespace, partition, cursor, version, updated_at)
         VALUES (?, ?, ?, 0, 1, ?)`,
      ).run(CONSUMER_ID, SOURCE_NAMESPACE, projectId, ts);
    }

    const events = db
      .prepare(
        `SELECT * FROM outbox
          WHERE project_id = ? AND commit_seq > ?
          ORDER BY commit_seq, event_index
          LIMIT ?`,
      )
      .all(projectId, cursor, Math.max(1, Math.min(1000, Number(limit) || 200)));

    const created = [];
    let skipped = 0;
    let maxCommit = cursor;
    let nextSeq = db
      .prepare("SELECT COALESCE(MAX(feed_seq), 0) + 1 AS n FROM feed_entries WHERE channel_id = ?")
      .get(channelId).n;
    for (const event of events) {
      maxCommit = Math.max(maxCommit, event.commit_seq);
      const payload = parseJson(event.payload, {});
      // 复合事件分流，必须在算 kind 之前：处置态变更要映射成专用 kind。
      // changed_fields 在 outbox 的列上（makeEventSink 的顶层字段），payload 里没有；
      // 老事件可能两者都没有，此时按「不是处置变更」处理（不投影），宁可少一条也不误判。
      if (event.event_type === "vulnerability.state_changed") {
        const fromColumn = parseJson(event.changed_fields, []);
        const fields = Array.isArray(fromColumn) ? fromColumn : [];
        if (!fields.includes("lifecycle")) { skipped += 1; continue; }
        event.event_type = "vulnerability.lifecycle_changed";
      }
      const kind = kindForEvent(event.event_type);
      const revision = 1;
      const id = entryIdFor(channelId, SOURCE_NAMESPACE, event.event_id, kind, revision);
      const exists = db.prepare("SELECT 1 AS hit FROM feed_entries WHERE id = ?").get(id);
      if (exists) { skipped += 1; continue; }

      const feedSeq = nextSeq;
      nextSeq += 1;
      // 卡片自包含：message.received 的载荷只有 message_id，正文在 messages 表；
      // 投影是读模型，允许在投影时补齐展示所需字段（业务真值仍在 messages）。
      if (event.event_type === "message.received" && typeof payload.message_id === "string") {
        const message = db.prepare("SELECT content, created_by FROM messages WHERE project_id = ? AND id = ?")
          .get(projectId, payload.message_id);
        if (message) {
          payload.content = message.content;
          if (typeof payload.actor !== "string") payload.actor = message.created_by;
        }
      }
      const authorRole = typeof payload.role === "string" ? payload.role : null;
      const authorActor = typeof payload.actor_id === "string"
        ? payload.actor_id
        : (typeof payload.actor === "string" ? payload.actor : null);

      db.prepare(
        `INSERT INTO feed_entries (id, channel_id, project_id, feed_seq, kind, author_role, author_actor_id,
           source_namespace, source_id, source_revision, occurred_at, recorded_at, payload, replaces_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      ).run(
        id, channelId, projectId, feedSeq, kind, authorRole, authorActor,
        SOURCE_NAMESPACE, event.event_id, revision, event.created_at, ts, JSON.stringify(payload),
      );

      for (const subjectId of parseJson(event.subject_ids, [])) {
        const refKind = refKindForId(subjectId);
        if (refKind === null) continue;
        db.prepare(
          "INSERT OR IGNORE INTO feed_entry_links (entry_id, project_id, ref_kind, ref_id) VALUES (?, ?, ?, ?)",
        ).run(id, projectId, refKind, subjectId);
      }
      created.push({
        id,
        channel_id: channelId,
        project_id: projectId,
        feed_seq: feedSeq,
        kind,
        author_role: authorRole,
        author_actor_id: authorActor,
        source_namespace: SOURCE_NAMESPACE,
        source_id: event.event_id,
        source_revision: revision,
        occurred_at: event.created_at,
        recorded_at: ts,
        payload,
        replaces_id: null,
        important: IMPORTANT_KINDS.has(kind),
      });
    }

    // 游标推进与卡片写入同一事务（§8.4）：任何一步失败整体回滚。
    if (maxCommit > cursor) {
      db.prepare(
        `UPDATE feed_projection_cursors SET cursor = ?, updated_at = ?
          WHERE consumer_id = ? AND source_namespace = ? AND partition = ?`,
      ).run(maxCommit, ts, CONSUMER_ID, SOURCE_NAMESPACE, projectId);
    }

    return { projected: created.length, skipped, cursor: maxCommit, entries: created };
  });
}

/** 业务编号 → 引用类型（卡片 links 用；未知前缀不猜测）。 */
function refKindForId(id) {
  const value = String(id || "");
  if (value.startsWith("I-")) return "intent";
  if (value.startsWith("ATT-")) return "attempt";
  if (value.startsWith("MSG-")) return "message";
  if (value.startsWith("RUN-")) return "run";
  if (value.startsWith("CAP-")) return "capture";
  if (value.startsWith("BLB-") || value.startsWith("BLOB-")) return "blob";
  if (value.startsWith("DEC-")) return "decision";
  if (value.startsWith("VJ-") || value.startsWith("VER-")) return "verification_job";
  if (value.startsWith("VR-")) return "verification_result";
  if (value.startsWith("O-")) return "observation";
  if (value.startsWith("A-")) return "asset";
  if (value.startsWith("REQ-")) return "requirement";
  if (value.startsWith("H-")) return "hypothesis";
  // 漏洞：lifecycle 卡片的 subject 就是 V-xxxx，缺这一条会让卡片没有任何 link，
  // 前端 detailLinkOf() 只能退化成「点不开」。
  if (value.startsWith("V-")) return "vulnerability";
  return null;
}

/**
 * 查询主群（游标分页；过滤空结果仍推进 scanned_through，§10）。
 * @returns {{ entries: object[], next_cursor: number|null, scanned_through: number, has_more: boolean }}
 */
/**
 * 角色 → 推断依据。与前端 inferRole() 保持一致：
 * author_role 为 NULL 的 kind 按语义归属到对应角色。
 * 旧数据里 orchestrator 是 planner 的历史名，这里一并归到 planner。
 */
const KIND_ROLE = Object.freeze({
  user: { kinds: ["user.message"] },
  planner: { kinds: ["decision.recorded", "plan.received"] },
  orchestrator: { kinds: ["decision.recorded", "plan.received"] },
  worker: { kinds: ["observation.appended"] },
  reporter: { kinds: ["verification.result"] },
  verifier: { kinds: ["verification.result"] },
  main: { kinds: ["message.handled"] },
});

export async function readFeed(pctx, {
  projectId,
  after = 0,
  limit = 50,
  kinds = null,
  role = null,
  actor = null,
  since = null,
  until = null,
  importantOnly = false,
  tail = false,
  before = null,
} = {}) {
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const channelId = ensureMainChannel(db, projectId, new Date().toISOString());
    // 三种取数方向，子句也各不相同：
    //   tail     —— 首屏最近一页：不带 feed_seq 下界；
    //   backfill —— 向更早翻页：只受 feed_seq < before 约束（不能带 after，否则
    //               和「after=当前高水位」冲突成空集，这正是「加载更早」取不到数的原因）；
    //   默认      —— 增量：feed_seq > after。
    const backfill = before !== null && before !== undefined && Number(before) > 0;
    const clauses = tail || backfill ? ["channel_id = ?"] : ["channel_id = ?", "feed_seq > ?"];
    const params = tail || backfill ? [channelId] : [channelId, Number(after) || 0];
    if (Array.isArray(kinds) && kinds.length > 0) {
      clauses.push(`kind IN (${kinds.map(() => "?").join(",")})`);
      params.push(...kinds);
    }
    if (role) {
      // 角色过滤不能只看 author_role：decision.recorded 的 author_role 全为 NULL
      //（实测 705 条），而前端把它显示成「规划者」。服务端必须按同一套 kind→角色
      // 推断来过滤，否则「仅规划」永远 0 条。
      // 映射保持与前端 inferRole() 一致：
      //   user.message→user, decision.recorded→planner, observation.appended→worker,
      //   verification.result→reporter, message.handled→main
      const inferred = KIND_ROLE[role];
      const kindList = inferred ? inferred.kinds : [];
      const conditions = ["author_role = ?"];
      const args = [role];
      if (kindList.length > 0) {
        conditions.push(`(author_role IS NULL AND kind IN (${kindList.map(() => "?").join(",")}))`);
        args.push(...kindList);
      }
      clauses.push(`(${conditions.join(" OR ")})`);
      params.push(...args);
    }
    if (actor) {
      clauses.push("author_actor_id = ?");
      params.push(actor);
    }
    if (since) {
      clauses.push("occurred_at >= ?");
      params.push(since);
    }
    if (until) {
      clauses.push("occurred_at <= ?");
      params.push(until);
    }
    if (importantOnly) {
      clauses.push(`kind IN (${[...IMPORTANT_KINDS].map(() => "?").join(",")})`);
      params.push(...IMPORTANT_KINDS);
    }
    // before：向「更早」翻页（用户点「加载更早」）。取 feed_seq < before 的最后一页，
    // 倒序取再翻正，与 tail 同一套方向处理，只是上界换成游标而不是「全部」。
    if (backfill) {
      clauses.push("feed_seq < ?");
      params.push(Number(before));
    }
    const pageSize = Math.max(1, Math.min(200, Number(limit) || 50));
    let rows;
    let hasMore;
    if (tail) {
      // 首屏：最近 pageSize 条，一次性快照，后面靠 after 增量追。
      rows = db.prepare(`SELECT * FROM feed_entries WHERE ${clauses.join(" AND ")} ORDER BY feed_seq DESC LIMIT ?`)
        .all(...params, pageSize).reverse();
      hasMore = false;
    } else if (backfill) {
      // 加载更早：多取一条判断「前面还有没有」，返回时丢掉那条多取的。
      rows = db.prepare(`SELECT * FROM feed_entries WHERE ${clauses.join(" AND ")} ORDER BY feed_seq DESC LIMIT ?`)
        .all(...params, pageSize + 1).reverse();
      hasMore = rows.length > pageSize;
    } else {
      rows = db.prepare(`SELECT * FROM feed_entries WHERE ${clauses.join(" AND ")} ORDER BY feed_seq LIMIT ?`)
        .all(...params, pageSize + 1);
      hasMore = rows.length > pageSize;
    }
    // backfill 的方向是 DESC（要保留最后 pageSize 条），所以尾部截断；其余保留头部。
    const page = hasMore ? (backfill ? rows.slice(-pageSize) : rows.slice(0, pageSize)) : rows;

    let scannedThrough = Number(after) || 0;
    if (page.length > 0) {
      // backfill 是往回翻历史，不能把「增量游标」往前拽：否则下一次 poll 会重放
      // 我们刚补的那段历史。这里保持客户端给的 after（通常是当前最高水位）。
      scannedThrough = backfill ? (Number(after) || page[page.length - 1].feed_seq) : page[page.length - 1].feed_seq;
    } else {
      // 过滤无命中：把扫描边界推进到当前高水位（否则客户端反复读同一段）。
      const high = db
        .prepare("SELECT COALESCE(MAX(feed_seq), 0) AS n FROM feed_entries WHERE channel_id = ?")
        .get(channelId).n;
      scannedThrough = backfill ? (Number(after) || high) : high;
    }

    const entries = page.map(viewEntry);
    for (const entry of entries) {
      entry.links = db
        .prepare("SELECT ref_kind, ref_id FROM feed_entry_links WHERE entry_id = ? ORDER BY ref_kind, ref_id")
        .all(entry.id)
        .map((row) => ({ kind: row.ref_kind, id: row.ref_id }));
    }
    // 卡片自包含（v1.2）：主群页面要能直接说清「谁接了哪个任务、基于哪版需求」，
    // 不必为每张卡再发一轮详情请求。这里批量补意图与 Attempt 的最小字段。
    const intentIds = [...new Set(entries.flatMap((entry) => (entry.links ?? [])
      .filter((link) => link.kind === "intent").map((link) => link.id)))];
    const attemptIds = [...new Set(entries.flatMap((entry) => (entry.links ?? [])
      .filter((link) => link.kind === "attempt").map((link) => link.id)))];
    const intentRows = intentIds.length === 0 ? [] : db
      .prepare(`SELECT id, question, status, requirement_version_id FROM intents
                 WHERE project_id = ? AND id IN (${intentIds.map(() => "?").join(",")})`)
      .all(projectId, ...intentIds);
    const attemptRows = attemptIds.length === 0 ? [] : db
      .prepare(`SELECT id, worker_id, status, intent_id, created_at, updated_seq FROM attempts
                 WHERE project_id = ? AND id IN (${attemptIds.map(() => "?").join(",")})`)
      .all(projectId, ...attemptIds);
    // 每次执行的工具调用摘要：会话气泡要能说清「这个角色刚才做了什么」。
    // 只取名字/状态/计数，不搬 args_digest 与证据引用（那些在详情里看）。
    const attemptStats = attemptIds.length === 0 ? [] : db
      .prepare(`SELECT attempt_id, tool_name, status, COUNT(*) AS c
                  FROM tool_calls
                 WHERE project_id = ? AND attempt_id IN (${attemptIds.map(() => "?").join(",")})
                 GROUP BY attempt_id, tool_name, status`)
      .all(projectId, ...attemptIds);
    const statsByAttempt = new Map();
    for (const row of attemptStats) {
      if (!statsByAttempt.has(row.attempt_id)) statsByAttempt.set(row.attempt_id, { total: 0, tools: [], failed: 0 });
      const bucket = statsByAttempt.get(row.attempt_id);
      bucket.total += row.c;
      if (row.status === "failed") bucket.failed += row.c;
      const existing = bucket.tools.find((tool) => tool.name === row.tool_name);
      if (existing) existing.count += row.c;
      else bucket.tools.push({ name: row.tool_name, count: row.c, status: row.status });
    }
    const intentsById = new Map(intentRows.map((row) => [row.id, row]));
    const attemptsById = new Map(attemptRows.map((row) => [row.id, row]));
    for (const entry of entries) {
      const intentId = (entry.links ?? []).find((link) => link.kind === "intent")?.id;
      const attemptId = (entry.links ?? []).find((link) => link.kind === "attempt")?.id;
      entry.intent = intentId ? intentsById.get(intentId) ?? null : null;
      const attempt = attemptId ? attemptsById.get(attemptId) ?? null : null;
      if (attempt) {
        const stats = statsByAttempt.get(attempt.id);
        entry.attempt = {
          ...attempt,
          tool_total: stats?.total ?? 0,
          tool_failed: stats?.failed ?? 0,
          // 按调用次数降序，最多 4 个，前端直接渲染成「http_request ×37」这种行
          tools: (stats?.tools ?? []).sort((a, b) => b.count - a.count).slice(0, 4),
        };
      } else {
        entry.attempt = null;
      }
      // Worker 执行卡片（对齐参考实现的 workerMeta）：
      // 观察类条目带一次完整执行，把它这次调了哪些工具、耗时多久、产出了什么
      // 拼成卡片所需的最小结构。思考链取不到模型原文（未持久化），
      // 用「执行摘要」代替——如实说明这是从日志归纳的，不是模型自述。
      if (entry.kind === "observation.appended" && (entry.attempt?.tool_total ?? 0) > 0) {
        const stats = statsByAttempt.get(entry.attempt.id);
        const started = entry.attempt.created_at ? Date.parse(entry.attempt.created_at) : NaN;
        const ended = entry.occurred_at ? Date.parse(entry.occurred_at) : NaN;
        const seconds = Number.isFinite(started) && Number.isFinite(ended) && ended > started
          ? Math.round((ended - started) / 1000) : null;
        const topTools = (stats?.tools ?? []).sort((a, b) => b.count - a.count).slice(0, 3);
        const statement = typeof entry.payload?.statement === "string" ? entry.payload.statement : "";
        entry.workerMeta = {
          // 主工具名：调用次数最多的那个，前端显示成「工具调用: http_request」
          toolName: topTools[0]?.name ?? "unknown",
          duration: seconds === null ? "—" : seconds >= 60 ? `${Math.round(seconds / 60)} 分 ${seconds % 60} 秒` : `${seconds} 秒`,
          thoughts: [
            `本轮共 ${stats?.total ?? 0} 次工具调用${(stats?.failed ?? 0) > 0 ? `（失败 ${stats.failed} 次）` : ""}：${topTools.map((tool) => `${tool.name}×${tool.count}`).join("、")}`,
            statement ? `写回观察：${statement.slice(0, 90)}${statement.length > 90 ? "…" : ""}` : "本轮未写回观察正文",
          ],
          artifactTitle: `${entry.attempt.id}.observation.txt`,
          artifactCode: statement || "（本轮无观察正文）",
        };
      } else {
        entry.workerMeta = null;
      }
    }
    return {
      entries,
      next_cursor: hasMore ? scannedThrough : null,
      scanned_through: scannedThrough,
      has_more: hasMore,
    };
  });
}

/** 读游标（诊断/测试）。 */
export async function readFeedCursor(pctx, { projectId } = {}) {
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const row = db
      .prepare("SELECT * FROM feed_projection_cursors WHERE consumer_id = ? AND source_namespace = ? AND partition = ?")
      .get(CONSUMER_ID, SOURCE_NAMESPACE, projectId);
    return row ? { cursor: row.cursor, version: row.version } : null;
  });
}

/** 用户阅读位置（与投影进度独立，§9.4）。 */
export async function markFeedRead(pctx, { userId, projectId, seq, now = null } = {}) {
  if (!userId) throw apiError("BAD_REQUEST", "markFeedRead 需要 userId");
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const ts = now || new Date().toISOString();
    const channelId = ensureMainChannel(db, projectId, ts);
    const target = Math.max(0, Number(seq) || 0);
    const existing = db
      .prepare("SELECT last_read_seq FROM feed_read_positions WHERE user_id = ? AND channel_id = ?")
      .get(userId, channelId);
    const next = Math.max(existing?.last_read_seq ?? 0, target); // 只前进，不回退
    db.prepare(
      `INSERT INTO feed_read_positions (user_id, channel_id, last_read_seq, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id, channel_id) DO UPDATE SET last_read_seq = excluded.last_read_seq, updated_at = excluded.updated_at`,
    ).run(userId, channelId, next, ts);
    return { user_id: userId, channel_id: channelId, last_read_seq: next };
  });
}

/** 读用户阅读位置与未读数。 */
export async function readFeedReadPosition(pctx, { userId, projectId } = {}) {
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const channelId = ensureMainChannel(db, projectId, new Date().toISOString());
    const row = db
      .prepare("SELECT last_read_seq FROM feed_read_positions WHERE user_id = ? AND channel_id = ?")
      .get(userId, channelId);
    const lastRead = row?.last_read_seq ?? 0;
    const high = db.prepare("SELECT COALESCE(MAX(feed_seq), 0) AS n FROM feed_entries WHERE channel_id = ?")
      .get(channelId).n;
    return { channel_id: channelId, last_read_seq: lastRead, high_watermark: high, unread: Math.max(0, high - lastRead) };
  });
}

export const FEED_IMPORTANT_KINDS = [...IMPORTANT_KINDS];
