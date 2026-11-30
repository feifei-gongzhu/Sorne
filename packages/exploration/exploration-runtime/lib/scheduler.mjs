/**
 * T14 —— 确定性调度器（报告 §5.2、§9.4、§12.5、§22.1）。
 *
 * 职责边界：
 *   - 这里只做**确定性维护**：获取/续租项目执行所有权、把待处理用户消息转成角色待办、
 *     执行状态清扫（停止立即生效/租约到期）。不含任何模型调用，因此没有可用模型时
 *     仍能记录执行故障、维护租约并提供状态（§22.1「先拆开确定性维护和模型驱动」）。
 *   - 真正驱动角色 run 的是模型侧调度（后续段接入：认领待办 → adapter.start），
 *     它必须在拿到本节产出的待办与 owner generation 之后才能派发。
 *
 * 与 Sorne 现行 runtime 的差异（报告 §4.3 缺口表）：
 *   - 去重不再用进程内 Map/Set，而是 runtime_work_items 的活动态唯一索引；
 *   - 执行权不再只靠进程内标志，而是 runtime_owners 的 generation CAS（§5.2）；
 *   - 启动即跑一轮维护，不因 provider 未配置而提前退出（§12.5 第 6–8 步）。
 */
import { getStore } from "@deepseek-ai/exploration-domain/lib/store/record-service.mjs";
import { addIntent } from "@deepseek-ai/exploration-domain/lib/store/steering.mjs";
import { createProjectLoops } from "./project-loops.mjs";
import { projectFeed } from "@deepseek-ai/exploration-domain/lib/store/feed.mjs";
import {
  DEFAULT_VERIFICATION_POLICY,
  requestVerification,
} from "@deepseek-ai/exploration-domain/lib/store/verification.mjs";
import {
  acquireOwner,
  completeWorkItem,
  enqueueWorkItem,
  reclaimStaleClaims,
  releaseOwner,
} from "@deepseek-ai/exploration-domain/lib/store/work-items.mjs";

/** 新建/未配置项目的默认并发；与 record-service 的 DEFAULT_MAX_ACTIVE_ATTEMPTS 保持一致。 */
const DEFAULT_ACTIVE_ATTEMPTS = 8
/** 硬上限：与设置页的 1–16 范围一致。 */
const MAX_ACTIVE_ATTEMPTS = 16
const DEFAULT_TICK_MS = 5_000;
// 单条意图累计派发上限：超过即不再自动派发（仍可由 planner 显式重开）。
// 有些意图在被判定完成前会一直停在 proposed（例如「仅收尾/复述」类），
// 按 created_seq 排队的旧实现让它们长期占据队首名额（实测单条被派发 39 次），
// 新意图永远轮不到。这道上限保证排班机会不会被少数条目独占。
const MAX_DISPATCH_PER_INTENT = 8;
// 租约必须覆盖「一次完整角色运行」的耗时：tick 在驱动角色时是同步等待的，
// 期间不会续租。实测单次协调器运行 25–65 秒，30 秒 TTL 会每轮必然过期，
// 导致调度权反复易主、worker 待办永远轮不到（表现为项目「卡住」）。
// 租约本意是「进程崩溃后可被接管」，取 10 分钟既满足故障接管又覆盖运行时长。
const DEFAULT_LEASE_TTL_MS = 10 * 60_000;

/**
 * @param {{ service: object, ownerId: string, tickMs?: number, leaseTtlMs?: number,
 *   coverageGapCooldownMs?: number, plannerHeartbeatMs?: number,
 *   logger?: object, driver?: object }} input
 * service 为 exploration-runtime 服务（service.pctx / service.ready / service.domain）。
 */
export function createScheduler({ service, ownerId, tickMs = DEFAULT_TICK_MS, leaseTtlMs = DEFAULT_LEASE_TTL_MS, coverageGapCooldownMs = 6 * 60 * 60_000, plannerHeartbeatMs = 10 * 60_000, logger = null, driver = null, driverMode = "tick" } = {}) {
  if (!service || typeof service.ready === "undefined") throw new Error("createScheduler: 需要 exploration 运行时服务");
  if (!ownerId || typeof ownerId !== "string") throw new Error("createScheduler: 需要 ownerId");

  const log = logger ?? service.pctx?.logger ?? { info: () => {}, warn: () => {}, error: () => {} };
  let timer = null;
  let stopped = true;
  let lastResult = null;
  let released = false;
  // 每个项目只在本进程首个 tick 清理一次：上个进程遗留的 running 运行已无执行者，
  // 不清掉会永久占住「协调器单飞」名额与统计口径。
  const recoveredProjects = new Set();
  // 规划心跳：即使队列全空，也定期唤醒一次 Planner 重新审视探索地图。
  // 队列驱动只在「有 pending 待办」时前进，一旦意图耗尽就永久静止；
  // ARTEX 的做法是边沿通知 + 心跳兜底，这里补上心跳这一半。
  const lastPlannerBeat = new Map();
  // 常驻协程组（driverMode="loops"）：每项目 1 planner + N worker，各自独立循环。
  const projectLoops = new Map();

  /** 常驻 worker slot 数：跟随项目并发上限（1..16）。 */
  async function workerSlotCount(store, projectId) {
    const row = await store.runSerial((db) => db
      .prepare("SELECT resource_policy FROM projects WHERE id = ?").get(projectId));
    let policy = {};
    try { policy = row?.resource_policy ? JSON.parse(row.resource_policy) : {}; } catch { policy = {}; }
    const value = Number(policy.max_active_attempts);
    // 未显式配置时用默认 8（与建项默认值一致）；硬上限 16。
    if (!Number.isInteger(value) || value <= 0) return DEFAULT_ACTIVE_ATTEMPTS;
    return Math.min(value, MAX_ACTIVE_ATTEMPTS);
  }

  /**
   * 角色运行期间维持 owner 租约：tick 在 await 驱动时不续租，长时间运行会让
   * 租约过期、调度权被下一轮接管。心跳按 TTL/3 周期续租。
   * @returns {{ stop: () => void }}
   */
  function startOwnerHeartbeat(pctx, projectId, currentOwnerId, ttlMs) {
    const interval = Math.max(2_000, Math.floor(Math.max(1_000, ttlMs) / 3));
    const timer = setInterval(() => {
      void acquireOwner(pctx, { projectId, ownerId: currentOwnerId, ttlMs })
        .catch(() => { /* 续租失败不打断运行；下一轮 tick 重新评估所有权 */ });
    }, interval);
    if (typeof timer.unref === "function") timer.unref();
    return { stop: () => clearInterval(timer) };
  }

  async function activeProjects(store) {
    return store.runSerial((db) => db
      .prepare("SELECT id, status, execution_mode, auto_expand FROM projects WHERE status IN ('active','waiting_for_change') ORDER BY id")
      .all());
  }

  async function pendingUserMessages(store, projectId, limit = 50) {
    return store.runSerial((db) => db
      .prepare(
        `SELECT id, content, created_by FROM messages
          WHERE project_id = ? AND direction = 'user' AND status = 'received'
          ORDER BY created_seq LIMIT ?`,
      )
      .all(projectId, limit));
  }

  /** 同一工作对象在近期已有运行则视为已处理（§11.4 按工作对象+修订去重）。
   *  明确排除失败/超时结束的运行（error:* / timeout），避免 429 恢复后被 10 分钟窗口误压制。 */
  async function recentlyRan(store, projectId, workRef, windowMinutes = 10) {
    if (!workRef) return false;
    // 截止时间在 JS 侧算成与 started_at 同格式的 ISO 串：SQLite datetime('now')
    // 产出 “YYYY-MM-DD HH:MM:SS”，与 ISO 的 “T/ Z” 逐字符比较会恒为更大，
    // 去重窗口会退化成「今天跑过就永不再跑」。
    const cutoff = new Date(Date.now() - windowMinutes * 60_000).toISOString();
    const row = await store.runSerial((db) => db
      .prepare(`SELECT 1 AS hit FROM agent_runs
                 WHERE project_id = ? AND work_ref = ?
                   AND started_at IS NOT NULL
                   AND started_at > ?
                   AND (status = 'running'
                        OR (end_reason IS NOT NULL
                            AND end_reason NOT LIKE 'error:%'
                            AND end_reason != 'timeout'))
                 LIMIT 1`).get(projectId, workRef, cutoff));
    return row !== undefined;
  }

  /** 已完成的 gap 处置在配置冷却期内不重复唤醒；事件同时是 feed 的审计记录。 */
  async function coverageGapHandledRecently(store, projectId, assetId) {
    const duration = Math.max(0, Number(coverageGapCooldownMs) || 0);
    if (duration === 0) return false;
    const cutoff = new Date(Date.now() - duration).toISOString();
    const row = await store.runSerial((db) => db.prepare(
      `SELECT 1 AS hit FROM outbox
        WHERE project_id = ? AND event_type = 'coverage.gap_handled' AND created_at > ?
          AND EXISTS (SELECT 1 FROM json_each(subject_ids) WHERE value = ?)
        LIMIT 1`,
    ).get(projectId, cutoff, assetId));
    return row !== undefined;
  }

  /** 一轮确定性维护。可安全重复调用（去重靠数据库唯一索引）。 */
  async function tick() {
    const pctx = service.pctx;
    const store = await service.ready;
    const projects = await activeProjects(store);
    const activeIds = new Set(projects.map((p) => p.id));
    // 暂停/停止/删除的项目必须立刻回收其常驻协程，否则 loops 会继续消费待办并续租 owner。
    for (const [projectId, entry] of projectLoops) {
      if (activeIds.has(projectId)) continue;
      try { entry.loops.stop(); } catch { /* 单个协程组停止失败不阻断 */ }
      projectLoops.delete(projectId);
      log.info?.(`exploration-scheduler: 项目 ${projectId} 已非活跃，停止常驻协程`);
    }
    const report = [];

    for (const project of projects) {
      let owner;
      try {
        owner = await acquireOwner(pctx, { projectId: project.id, ownerId, ttlMs: leaseTtlMs });
      } catch (error) {
        // OWNER_HELD：另一个有效所有者正在调度该项目——本轮不介入（§5.2 单一执行所有者）。
        report.push({ projectId: project.id, skipped: error?.code ?? "OWNER_ERROR" });
        continue;
      }

      // 旧进程遗弃的认领：持有所有权后回收为 pending，否则待办永远卡住。
      try { await reclaimStaleClaims(pctx, { projectId: project.id, ownerGeneration: owner.owner.generation }); } catch { /* 回收失败不阻断本轮 */ }
      if (!recoveredProjects.has(project.id)) {
        recoveredProjects.add(project.id);
        try {
          const now = new Date().toISOString();
          // agent_runs 的 status CHECK 不含 'interrupted'——进程遗留的 running
          // 只能收口为 ended（end_reason=process_restart 保留归因），否则每次重启
          // 的清理都会被约束拒绝并静默失败，僵尸 running 行不断累积。
          const res = await store.runSerial((db) => db
            .prepare(`UPDATE agent_runs SET status = 'ended', ended_at = ?, end_reason = 'process_restart'
                       WHERE project_id = ? AND status = 'running' AND started_at < ?`)
            .run(now, project.id, now));
          if (res.changes > 0) {
            log.warn?.(`exploration-scheduler: 清理上个进程遗留的运行 ${res.changes} 个（项目 ${project.id}）`);
          }
        } catch { /* 清理失败不阻断维护 */ }
      }
      const messages = await pendingUserMessages(store, project.id);
      // 防自唤醒循环：该消息自身已产生过决定就不再重复入队（报告 §12.6）。
      // 判据必须是「这条消息」被某个决定消费过，不能退化成「消息之后有过任何决定」：
      // 项目只要有别的活动（worker 汇报、意图协调）就会不断产生决定，
      // 那种写法会把每一条新用户消息都误判为已处理而永久丢弃。
      const withDecisions = new Set(await store.runSerial((db) => db
        .prepare(`SELECT DISTINCT l.message_id AS id FROM message_links l
                    JOIN messages m ON m.id = l.message_id
                   WHERE m.project_id = ? AND l.link_kind = 'orchestration_decision'`)
        .all(project.id).map((row) => row.id)));
      const onlyFresh = messages.filter((row) => !withDecisions.has(row.id));
      messages.length = 0;
      messages.push(...onlyFresh);
      let enqueued = 0;
      const wakeRoles = new Set();
      const enqueueAndWake = async (role, sourceKind, sourceRef) => {
        const res = await enqueueWorkItem(pctx, {
          projectId: project.id,
          role,
          sourceKind,
          sourceRef,
        });
        if (res.created) {
          enqueued += 1;
          wakeRoles.add(role);
        }
        return res;
      };

      const isDirectMode = project.execution_mode === "direct" && project.auto_expand === 0;
      for (const message of messages) {
        if (isDirectMode) {
          // 直通模式：后续每条用户指令同样跳过 planner，直接生成高优意图由本轮立刻派发给 worker。
          const question = String(message.content ?? "").trim();
          if (question !== "") {
            await addIntent(pctx, {
              projectId: project.id,
              question,
              successCriteria: "完成单点验证并给出真实抓包/观察证据",
              priority: 10,
              actor: message.created_by || "user",
            });
            enqueued += 1;
            wakeRoles.add("worker");
          }
          await store.runSerial((db) => {
            db.prepare("UPDATE messages SET status = 'handled' WHERE project_id = ? AND id = ? AND status = 'received'")
              .run(project.id, message.id);
          });
        } else {
          // ARTEX 语义：用户消息进入后由规划者读取并据此规划（main 是对话式，
          // 不参与自动调度；人机接口只在聊天时唤起）。
          await enqueueAndWake("planner", "user_message", message.id);
        }
      }

      // 角色队列入队（持久事实 → 待办）：
      //   plan_runs.pending → planner；intents → dispatchAttempt → attempts.leased → worker；
      //   verifier 复验通过（review='clear'）→ reporter。
      const planRuns = await store.runSerial((db) => db
        .prepare("SELECT id FROM plan_runs WHERE project_id = ? AND status IN ('pending','in_flight') ORDER BY created_at LIMIT 20")
        .all(project.id));
      for (const row of planRuns) {
        if (await recentlyRan(store, project.id, `plan_run:${row.id}`)) continue;
        await enqueueAndWake("planner", "plan_run", row.id);
      }

      // 先将可执行的 proposed/queued 意图派发为 leased attempt，再紧接着入队给 worker：
      // 修复此前先扫 leased、后 dispatchAttempt 导致新意图白等一轮 tick（5 秒）的逆序气泡。
      const intents = await store.runSerial((db) => db
        .prepare(`SELECT i.id, i.priority,
                         (SELECT COUNT(*) FROM attempts a
                           WHERE a.project_id = i.project_id AND a.intent_id = i.id) AS dispatched
                    FROM intents i
                   WHERE i.project_id = ? AND i.status IN ('proposed','queued')
                     AND NOT EXISTS (SELECT 1 FROM attempts a
                                      WHERE a.project_id = i.project_id AND a.intent_id = i.id
                                        AND a.status IN ('leased','running'))
                   ORDER BY i.priority DESC, i.created_seq
                   LIMIT 20`)
        .all(project.id));
      for (const row of intents) {
        if (Number(row.dispatched ?? 0) >= MAX_DISPATCH_PER_INTENT) continue;
        try {
          const dispatched = await service.domain.dispatchAttempt({
            session: { project_id: project.id, actor: "scheduler", role: "runtime" },
            intentId: row.id,
            assignmentId: `auto:${row.id}:${owner.owner.generation}`,
            workerId: `worker-${project.id}`,
          });
          if (dispatched?.attempt) enqueued += 1;
        } catch (error) {
          if (error?.code !== "RESOURCE_LIMIT") {
            try { log.warn?.(`exploration-scheduler: 自动派发 ${row.id} 失败：${error?.code ?? error?.message}`); } catch { /* 忽略 */ }
          }
        }
      }

      // worker 待办：常驻协程（loops 模式）只认领待办、不会自己去扫 attempts 表，
      // 因此入队必须照旧由 tick 完成。
      const attempts = await store.runSerial((db) => db
        .prepare("SELECT id FROM attempts WHERE project_id = ? AND status = 'leased' ORDER BY created_at LIMIT 20")
        .all(project.id));
      if (attempts.length > 0) {
        const activeRefs = new Set(await store.runSerial((db) => db
          .prepare("SELECT work_ref FROM agent_runs WHERE project_id = ? AND role = 'worker' AND status = 'running'")
          .all(project.id).map((row) => row.work_ref).filter(Boolean)));
        for (const row of attempts) {
          const workRef = `attempt:${row.id}`;
          if (activeRefs.has(workRef)) continue;
          if (await recentlyRan(store, project.id, workRef)) continue;
          await enqueueAndWake("worker", "attempt", row.id);
        }
      }
      // 汇报是独立于意图修订的协调输入。按汇报编号入队，避免同一意图刚被协调过时
      // intent:<id> 的近期运行窗口吞掉新的执行结果。
      const workerReports = await store.runSerial((db) => db
        .prepare(`SELECT r.id, r.kind, i.status AS intent_status
                    FROM worker_reports r
                    LEFT JOIN intents i ON i.project_id = r.project_id AND i.id = r.intent_id
                   WHERE r.project_id = ? AND r.handling_status = 'pending'
                   ORDER BY r.created_seq LIMIT 20`)
        .all(project.id));
      for (const row of workerReports) {
        if (isDirectMode && (row.kind === "completion" || row.intent_status === "resolved")) {
          // 直通单点模式：意图已完成收口时直接归档汇报，避免额外冷启动一轮 planner。
          await store.runSerial((db) => {
            db.prepare(
              `UPDATE worker_reports SET handling_status = 'handled'
                WHERE project_id = ? AND id = ? AND handling_status = 'pending'`,
            ).run(project.id, row.id);
          });
          continue;
        }
        if (await recentlyRan(store, project.id, `worker_report:${row.id}`)) continue;
        await enqueueAndWake("planner", "worker_report", row.id);
      }

      // 仅当项目允许自动外扩（auto_expand !== 0）时，才巡检未锚定分支与触发规划心跳；
      // direct 单点直通任务关闭自动外扩，跑完即干净收口。
      if (project.auto_expand !== 0) {
        const cycle = await store.runSerial((db) => db.prepare(
          `SELECT
             (SELECT COUNT(*) FROM attempts
               WHERE project_id = ? AND status IN ('leased','running')) AS active_attempts,
             (SELECT COUNT(*) FROM intents
               WHERE project_id = ? AND status IN ('proposed','queued','running')) AS open_intents,
             (SELECT COUNT(*) FROM worker_reports
               WHERE project_id = ? AND handling_status = 'pending') AS pending_reports,
             (SELECT COUNT(*) FROM plan_runs
               WHERE project_id = ? AND status IN ('pending','in_flight')) AS active_plans`,
        ).get(project.id, project.id, project.id, project.id));
        if (cycle.active_attempts === 0 && cycle.open_intents === 0
            && cycle.pending_reports === 0 && cycle.active_plans === 0) {
          const coverageGaps = await store.runSerial((db) => db.prepare(
            `WITH RECURSIVE descendants(root_id, id, activity_seq) AS (
               SELECT id, id, created_seq FROM assets
                WHERE project_id = ? AND merged_into IS NULL
               UNION ALL
               SELECT d.root_id, child.id, child.created_seq
                 FROM descendants d JOIN assets child ON child.parent_asset_id = d.id
                WHERE child.project_id = ? AND child.merged_into IS NULL
             ), branch_activity AS (
               SELECT root_id, MAX(activity_seq) AS latest_seq FROM descendants GROUP BY root_id
             )
             SELECT a.id FROM assets a JOIN branch_activity activity ON activity.root_id = a.id
              WHERE a.project_id = ?
                AND (
                  (a.parent_asset_id IS NOT NULL
                    AND a.asset_type IN ('product','version','entry','component','technology'))
                  OR
                  (a.parent_asset_id IS NULL AND a.asset_type IN ('host','service')
                    AND NOT EXISTS (SELECT 1 FROM assets child
                      WHERE child.project_id = a.project_id AND child.parent_asset_id = a.id
                        AND child.merged_into IS NULL))
                )
                AND a.scope_status != 'denied'
                AND a.merged_into IS NULL
                AND NOT EXISTS (
                  SELECT 1 FROM intent_target_assets ita
                   WHERE ita.project_id = a.project_id AND ita.asset_id = a.id
                )
                AND NOT EXISTS (
                  SELECT 1 FROM relations history
                   WHERE history.project_id = a.project_id AND history.relation_type = 'targets'
                     AND history.to_id = a.id
                     AND history.from_id IN (SELECT id FROM intents WHERE project_id = a.project_id)
                )
                AND NOT EXISTS (
                  SELECT 1 FROM branch_shelving s
                   WHERE s.project_id = a.project_id AND s.branch_id = a.id
                     AND s.branch_kind = 'asset' AND s.status = 'shelved'
                     AND s.created_seq >= activity.latest_seq
                )
              ORDER BY a.created_seq LIMIT 20`,
          ).all(project.id, project.id, project.id));
          for (const row of coverageGaps) {
            if (await coverageGapHandledRecently(store, project.id, row.id)) continue;
            if (await recentlyRan(store, project.id, `coverage_gap:${row.id}`)) continue;
            await enqueueAndWake("planner", "coverage_gap", row.id);
          }
        }
        try {
          const now = Date.now();
          const lastBeat = lastPlannerBeat.get(project.id) ?? 0;
          if (now - lastBeat >= plannerHeartbeatMs) {
            const idle = await store.runSerial((db) => db.prepare(
              `SELECT
                 (SELECT COUNT(*) FROM attempts WHERE project_id = ? AND status IN ('leased','running')) AS active_attempts,
                 (SELECT COUNT(*) FROM runtime_work_items WHERE project_id = ? AND status IN ('pending','claimed')) AS open_items,
                 (SELECT COUNT(*) FROM plan_runs WHERE project_id = ? AND status IN ('pending','in_flight')) AS active_plans,
                 (SELECT COUNT(*) FROM agent_runs WHERE project_id = ? AND status = 'running') AS running_runs`,
            ).get(project.id, project.id, project.id, project.id));
            const lastActivity = await store.runSerial((db) => db.prepare(
              `SELECT MAX(COALESCE(started_at, created_at)) AS at FROM agent_runs WHERE project_id = ?`,
            ).get(project.id));
            const lastAt = lastActivity?.at ? Date.parse(lastActivity.at) : 0;
            const quiet = Number.isFinite(lastAt) && lastAt > 0 && now - lastAt >= plannerHeartbeatMs;
            if (quiet && idle.active_attempts === 0 && idle.open_items === 0
                && idle.active_plans === 0 && idle.running_runs === 0) {
              lastPlannerBeat.set(project.id, now);
              await enqueueAndWake("planner", "heartbeat", `beat:${now}`);
              log.info?.(`exploration-scheduler: 规划心跳唤醒项目 ${project.id}`);
            }
          }
        } catch (error) {
          log.warn?.(`exploration-scheduler: 规划心跳失败：${error?.message ?? String(error)}`);
        }
      }

      // 报告撰写队列：已确认且独立复验通过（review='clear'）的漏洞若尚无报告版本，派给 reporter。
      const reportRows = await store.runSerial((db) => db
        .prepare(`SELECT v.id FROM vulnerabilities v
                   WHERE v.project_id = ? AND v.status = 'confirmed' AND v.review = 'clear'
                     AND NOT EXISTS (SELECT 1 FROM report_revisions r
                                      WHERE r.project_id = v.project_id AND r.report_kind = 'vulnerability'
                                        AND r.subject_id = v.id)
                   ORDER BY v.created_seq LIMIT 20`)
        .all(project.id));
      for (const row of reportRows) {
        await enqueueAndWake("reporter", "report_request", row.id);
      }

      // 独立 PoC 复验队列：已确认且处于待复核（review='pending'）的漏洞自动创建
      // verification_job 并派发给独立 verifier 角色重放验证（发现者与复验者隔离）。
      const pendingVerifyRows = await store.runSerial((db) => db
        .prepare(`SELECT v.id FROM vulnerabilities v
                   WHERE v.project_id = ? AND v.status = 'confirmed' AND v.review = 'pending'
                     AND NOT EXISTS (SELECT 1 FROM verification_jobs vj
                                      WHERE vj.project_id = v.project_id
                                        AND vj.subject_id = v.id
                                        AND vj.expected_evidence_revision = v.evidence_revision)
                   ORDER BY v.created_seq LIMIT 10`)
        .all(project.id));
      for (const row of pendingVerifyRows) {
        try {
          const rawRefs = await store.runSerial((db) => db
            .prepare(`SELECT member_id FROM evidence_memberships
                       WHERE project_id = ? AND subject_id = ? AND status = 'active'
                         AND member_kind IN ('blob','capture')
                       LIMIT 16`)
            .all(project.id, row.id)
            .map((r) => r.member_id));
          const req = await requestVerification(pctx, {
            session: { project_id: project.id, actor: "scheduler", role: "runtime" },
            input: {
              subject_id: row.id,
              policy_id: DEFAULT_VERIFICATION_POLICY.id,
              policy_version: DEFAULT_VERIFICATION_POLICY.version,
              conditions: ["trigger=auto_poc_verification"],
              raw_evidence_refs: rawRefs,
              auto_poc_replay: true,
            },
          });
          if (req?.job?.id) {
            await enqueueAndWake("verifier", "verification_job", req.job.id);
          }
        } catch (error) {
          log.warn?.(`exploration-scheduler: 自动创建验证任务失败（${row.id}）：${error?.message ?? String(error)}`);
        }
      }
      // 已有 pending verification_job 但尚未入队（例如进程重启或手工请求）→ 补入 verifier 队列。
      const openVerifyJobs = await store.runSerial((db) => db
        .prepare(`SELECT id FROM verification_jobs
                   WHERE project_id = ? AND status = 'pending'
                   ORDER BY created_seq LIMIT 10`)
        .all(project.id));
      for (const row of openVerifyJobs) {
        if (await recentlyRan(store, project.id, `verification_job:${row.id}`)) continue;
        await enqueueAndWake("verifier", "verification_job", row.id);
      }

      let swept = null;
      try {
        swept = await service.domain.sweepExecutionState(project.id);
      } catch (error) {
        swept = { error: error?.code ?? String(error?.message ?? error) };
      }
      // 孤儿意图对账：sweep 只处理有活跃 attempt 的执行态，对「attempt 已全部
      // 终态、意图却仍停在 running」的历史遗留无能为力。这层兜底此前从未接线，
      // 实测这类意图累积到 346 条（PRJ-0008 278 / PRJ-0009 68），界面永远
      // 显示「执行中」，也永远等不到一次状态迁移把它们收口。
      // 每轮限量 8 条：退回 queued 后下一轮就会被派发，一次全放会打满并发上限。
      let reconciled = null;
      try {
        reconciled = await service.domain.reconcileProjectOrphans(project.id, { limit: 8 });
      } catch (error) {
        reconciled = { error: error?.code ?? String(error?.message ?? error) };
      }

      // 模型侧：把本轮待办驱动成角色运行（无 driver 时只入队，保持确定性维护可独立运行）。
      // 角色运行可能持续数十秒；期间由独立心跳续租 owner，避免租约过期导致
      // 调度权易主（旧实现 30s TTL 下每轮必然过期）。
      let driven = null;
      if (driver) {
        // 驱动：每轮 runOnce 消费一批待办；runOnce 结束会 kick 自己，形成
        // 「消费完立刻评估下一轮」的连续流水（等价 ARTEX 的常驻循环，
        // 但复用队列 + 租约 + 审计这条已验证路径，避免另起一套生命周期）。
        if (driverMode === "loops") {
          // 常驻协程：首次获得所有权时启动；generation 或并发上限变化时重建，避免持过期代次运行。
          const slots = await workerSlotCount(store, project.id);
          const existing = projectLoops.get(project.id);
          if (!existing || existing.generation !== owner.owner.generation || existing.slots !== slots) {
            if (existing) {
              try { existing.loops.stop(); } catch { /* 忽略旧协程组停止异常 */ }
              projectLoops.delete(project.id);
            }
            const loops = createProjectLoops({
              service, driver, projectId: project.id,
              ownerGeneration: owner.owner.generation, ownerId, slots, logger: log,
            });
            projectLoops.set(project.id, { loops, generation: owner.owner.generation, slots });
            log.info?.(`exploration-scheduler: 项目 ${project.id} 启动常驻协程（1 planner + ${slots} worker）`);
          }
          driven = { mode: "loops" };
          if (wakeRoles.size > 0) {
            service.notifyWake?.(project.id, [...wakeRoles]);
          }
        } else {
          const heartbeat = startOwnerHeartbeat(pctx, project.id, ownerId, leaseTtlMs);
          try {
            driven = await driver.runOnce(project.id, owner.owner.generation);
          } catch (error) {
            driven = { error: error?.code ?? String(error?.message ?? error) };
          } finally {
            heartbeat.stop();
          }
        }
      }

      // 把本轮业务事件投影到主群（否则界面只有用户消息，看不到决定/运行/观察）。
      let projected = 0;
      try { projected = (await projectFeed(pctx, { projectId: project.id, limit: 2000 })).projected; } catch { /* 投影失败下轮重试 */ }
      if (projected > 0 || enqueued > 0) {
        service.emitProjectPulse?.(project.id, projected > 0 ? "feed" : "enqueued");
      }

      report.push({
        projectId: project.id,
        projected,
        generation: owner.owner.generation,
        pendingMessages: messages.length,
        enqueued,
        swept,
        reconciled: reconciled?.reconciled?.length ?? reconciled,
        driven,
      });
    }

    lastResult = { at: new Date().toISOString(), ownerId, projects: report };
    return lastResult;
  }

  // ── 事件驱动唤醒（对齐 ARTEX 的 Notify + debounce）─────────────────────
  // 轮询只在「有 pending 待办」时前进，写入完成后要等下一个 tick 才被看到。
  // 关键写入点调用 kick() 让调度立刻跑一轮；突发多次写入用 debounce 合并，
  // 避免一次工作流里几十次写入各触发一轮（那会放大模型调用）。
  let pendingKick = null;
  let kickTimer = null;
  let runTickFn = null;
  const KICK_DEBOUNCE_MS = 300;

  /**
   * 请求尽快调度一轮。合并短时间内的多次调用。
   * 未 start() 时是空操作（测试与一次性 tick 场景不受影响）。
   */
  function kick(reason = "write", { projectId = null, roles = null } = {}) {
    if (projectId) {
      try { service.notifyWake?.(projectId, roles); } catch { /* 唤醒失败不影响 debounce tick */ }
    }
    if (stopped || runTickFn === null) return;
    pendingKick = reason;
    if (kickTimer !== null) return;
    kickTimer = setTimeout(() => {
      kickTimer = null;
      const why = pendingKick ?? "write";
      pendingKick = null;
      runTickFn(`唤醒(${why})`);
    }, KICK_DEBOUNCE_MS);
    if (typeof kickTimer.unref === "function") kickTimer.unref();
  }

  function start() {
    if (!stopped) return;
    stopped = false;
    // 一轮维护可能包含真实模型运行（分钟级）。定时器不能等上一轮结束再触发，
    // 因此必须显式互斥：否则多个 tick 同时跑 driver，会叠出并行运行。
    let inFlight = false;
    let startedAt = 0;
    // 单轮上限：角色运行卡住（模型不收敛、adapter 不返回）时必须让出调度权，
    // 否则 inFlight 永久为 true，项目后续 tick 会被静默跳过（表现为「项目卡住」）。
    const TICK_DEADLINE_MS = 10 * 60_000;
    const runTick = (label) => {
      if (inFlight) {
        if (Date.now() - startedAt < TICK_DEADLINE_MS) return;
        log.warn?.(`exploration-scheduler: ${label}超过单轮上限，放弃等待并继续下一轮`);
      }
      inFlight = true;
      startedAt = Date.now();
      void tick()
        .catch((error) => log.error?.(`exploration-scheduler: ${label}失败：${error?.message ?? String(error)}`))
        .finally(() => { inFlight = false; startedAt = 0; });
    };
    // 启动即跑一轮：不等待第一个 interval（§12.5 启动恢复顺序）。
    runTickFn = runTick;
    runTick("首轮维护");
    timer = setInterval(() => runTick("维护"), Math.max(200, Number(tickMs) || DEFAULT_TICK_MS));
    if (typeof timer.unref === "function") timer.unref();
  }

  async function stop() {
    // 即使从未 start() 也要执行释放：调用方可能只用 tick() 做一次性维护。
    stopped = true;
    runTickFn = null;
    if (kickTimer !== null) { clearTimeout(kickTimer); kickTimer = null; }
    if (timer) { clearInterval(timer); timer = null; }
    // 常驻协程必须显式停掉：它们各自 while 循环调 driveOne，
    // 进程退出/调度器重建时若不 stop，旧协程会带着过期 generation 继续跑，
    // 表现为「重启后仍有两份 worker 在抢同一批 attempt」。
    for (const [projectId, entry] of projectLoops) {
      try { entry.loops.stop(); } catch { /* 单个协程组停止失败不阻断 */ }
      projectLoops.delete(projectId);
    }
    if (released) return;
    released = true;
    const store = await service.ready;
    const projects = await activeProjects(store);
    for (const project of projects) {
      try {
        await releaseOwner(service.pctx, { projectId: project.id, ownerId, generation: (await readGeneration(project.id)) });
      } catch {
        // 释放失败不阻断退出（例如已被接管：generation 不匹配时本就应拒绝）。
      }
    }
    async function readGeneration(projectId) {
      return store.runSerial((db) => db.prepare("SELECT generation FROM runtime_owners WHERE project_id = ?").get(projectId)?.generation ?? 0);
    }
  }

  return {
    start,
    stop,
    tick,
    kick,
    get lastResult() { return lastResult; },
    /** 认领后完成一项待办（模型侧调度在角色 run 结束后调用）。 */
    complete: (itemId, generation, status = "done") => completeWorkItem(service.pctx, { itemId, ownerGeneration: generation, status }),
  };
}
