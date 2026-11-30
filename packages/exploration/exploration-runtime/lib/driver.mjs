/**
 * 模型侧驱动（P3 闭环的关键缺失段）：把持久待办认领成角色原生运行。
 *
 * 分工（报告 §22.1「先拆开确定性维护和模型驱动」）：
 *   - 确定性维护（scheduler.mjs）：所有权、待办入队、执行清扫——不需要模型；
 *   - 本模块：认领待办 → adapter.start 对应角色 → 等运行收敛 → 完成/放回。
 *
 * 失败语义（§12.3）：
 *   - provider 故障：放回待办并设 next_eligible_at（按 provider 退避），不消耗方向预算；
 *   - executor/target：计入预算后重派（本次实现为放回带短退避，计数由 attempts/预算侧承担）；
 *   - control/domain：直接标记完成（避免无意义重试），由业务记录表达原因。
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { classifyFailure } from "@deepseek-ai/exploration-domain/lib/store/failure-domains.mjs";
import { getMessage } from "@deepseek-ai/exploration-domain/lib/store/messages.mjs";
import {
  claimWorkItems,
  completeWorkItem,
  releaseWorkItem,
} from "@deepseek-ai/exploration-domain/lib/store/work-items.mjs";
import {
  providerInBackoff,
  recordProviderFailure,
  recordProviderSuccess,
} from "@deepseek-ai/exploration-domain/lib/store/provider-health.mjs";
import { recordCoverageGapHandled } from "@deepseek-ai/exploration-domain/lib/store/scheduling.mjs";
import { renderAnchorsBlock } from "@deepseek-ai/exploration-domain/lib/store/ref-briefs.mjs";
import { renderCredentialsBlock } from "@deepseek-ai/exploration-domain/lib/store/credentials.mjs";
import {
  extractLastTurnEnd,
  formatTurnEndReason,
  renderPlannerTodos,
} from "./adapter/native-agent-adapter.mjs";

/** JSON 列 → 字符串数组（缺失/损坏一律空数组，不抛）。 */
function parseIdList(value) {
  if (Array.isArray(value)) return value.filter((item) => typeof item === "string");
  if (typeof value !== "string" || value.trim() === "") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : [];
  } catch {
    return [];
  }
}

/** 未显式配置时的默认并行度；与 record-service 的默认值保持一致。 */
const DEFAULT_ACTIVE_ATTEMPTS = 8
const MAX_ACTIVE_ATTEMPTS = 16
const RETRY_DELAY_MS = 15_000;

/** 待办重试代次：停止/取消后的 run 已终态，重放必须使用新的 command_id。 */
function driveRef(item) {
  return `drive:${item.id}:${item.attempt_count ?? 0}`;
}

/**
 * planner 跨唤醒待办 → 本轮 user turn（ARTEX planner.go:432-462 的 renderPlannerTodos
 * 拼 input 的同位置）。system 只留静态规划正文，态势与待办走 user：这两块可降级、
 * 容忍 stale，被 compaction 压掉无碍；worker 的意图才是必须进 system 的那个。
 */
function plannerTodoBlock(service, projectId) {
  return renderPlannerTodos(service.plannerTodoList?.(projectId) ?? []);
}

/**
 * worker 本次意图的 system prompt 块（ARTEX worker.go:400-418 的 renderIntentTask +
 * 启动指令同位置）。
 *
 * 必须进 system 的理由（ARTEX 注释原文）：system 每次 run 重拼、不吃 compaction，
 * 长 run 里意图永远在场，续跑时也不依赖 transcript 历史是否还留着那条首消息。代价是
 * system 混入 per-intent 易变数据、失去跨意图缓存复用——这是刻意的取舍。
 *
 * anchorsBlock（可选）：planner 声明的目标资产与依据记录摘要。ARTEX 在同一位置把
 * intent.asset_ids 对应的资产实体拼进 sysBody；这里放的是「编号 + 一行摘要」清单，
 * 正文仍按编号取（指针纪律）。
 *
 * 导出供测试构造**同一段文本**，避免测试手写一份、生产跑另一份。
 *
 * @param {{ intentId: string, question?: string, successCriteria?: string,
 *           anchorsBlock?: string }} input
 * @returns {string}
 */
export function buildWorkerIntentBlock({ intentId, question, successCriteria, deliverables = [], anchorsBlock = "", credentialsBlock = "" }) {
  const deliverableList = Array.isArray(deliverables) ? deliverables : [];
  const deliverableLines = deliverableList.length > 0
    ? [
        "必要交付物（调用 report_progress(kind='completion') 时必须在 deliverables_proof 中逐项提供真实记录 ID）：",
        ...deliverableList.map((entry, idx) => {
          const label = typeof entry === "string"
            ? entry
            : entry && typeof entry === "object"
              ? `${entry.key ? `[${entry.key}] ` : ""}${entry.description || entry.label || JSON.stringify(entry)}`
              : String(entry);
          return `  #${idx}: ${label}`;
        }),
      ].join("\n")
    : "";
  return [
    `\n\n【本次意图（贯穿整个 run，不可遗忘）】`,
    `意图编号：${intentId}`,
    `任务：${question ?? ""}`,
    `完成条件：${successCriteria || "按意图要求"}`,
    deliverableLines,
    "只做这一条、只产出事实/资产/漏洞记录，做完即停。",
    typeof anchorsBlock === "string" ? anchorsBlock : "",
    typeof credentialsBlock === "string" ? credentialsBlock : "",
  ].filter((part) => part !== "").join("\n");
}

/**
 * followup 只是把消息放进 inbox：在驱动循环真正开跑前 agent 仍是 idle。
 * 只按 status 判断会让 driver 以为「已收敛」而立刻完成待办，同一意图被反复派发，
 * 实测会叠出几十个并行协调器运行。收敛条件因此是「idle 且 inbox 已空」。
 */
function inboxPending(agent) {
  return (agent.inbox?.nextTurn?.length ?? 0) + (agent.inbox?.nextStep?.length ?? 0);
}

// 收敛等待上限：角色运行常含多轮工具调用与模型生成，90 秒会误判为超时，
// 进而把已完成的待办反复放回、无限重跑（实测单作业重试 21 次）。
// 取 10 分钟，覆盖一次完整复核/协调；真正的僵死由租约与进程清理兜底。
//
// 超时后的语义（对齐 ARTEX 的 settle 阶段）：不立刻判失败，而是先给一个结算窗口，
// 让模型把已识别的事实写回；结算窗口仍不收敛才放弃。这样长时间运行的产出不会
// 因为一次超时被全部丢弃、再从零重跑。
const SETTLE_WINDOW_MS = 2 * 60_000;

/**
 * 等待角色运行收敛。
 * @returns {Promise<"idle"|"settled"|"timeout">} timeout 表示结算窗口内仍未收敛。
 */
async function waitForIdle(ctx, agent, timeoutMs = 10 * 60_000) {
  const quiescent = () => agent.status === "idle" && inboxPending(agent) === 0;
  // 刚 start 的 agent 可能还没进入 running：直接判 idle 会让运行 0.1 秒就"收敛"，
  // 模型根本没跑（实测空转：3 分钟 750 个 0.13 秒的 worker 运行）。
  // 先给它一个短窗进入工作态；窗内仍 idle 才认为真没活。
  if (quiescent()) {
    const started = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 3_000);
      if (typeof timer.unref === "function") timer.unref();
      const dispose = ctx.on("agent/status", ({ agent: subject, status }) => {
        if (subject === agent && status !== "idle") { clearTimeout(timer); dispose(); resolve(true); }
      });
      if (!quiescent()) { clearTimeout(timer); dispose(); resolve(true); }
    });
    if (!started && quiescent()) return "idle";
  }
  return new Promise((resolve, reject) => {
    let finished = false;
    let mainTimer;
    let settleTimer;
    let dispose = () => {};
    const finish = (error, outcome = "idle") => {
      if (finished) return;
      finished = true;
      if (mainTimer) clearTimeout(mainTimer);
      if (settleTimer) clearTimeout(settleTimer);
      dispose();
      if (error) reject(error); else resolve(outcome);
    };
    dispose = ctx.on("agent/status", ({ agent: subject, status }) => {
      if (subject === agent && status === "idle" && inboxPending(agent) === 0) finish(null, "idle");
    });
    // 监听装好后再查一次：状态可能在检查与监听之间已经收敛（否则永久挂住，
    // 实测症状是待办卡在 claimed、attempt_count 不断累加却永不完成）。
    if (quiescent()) { finish(null, "idle"); return; }
    // 主等待到点 → 进入结算窗口：主动注入收尾提醒，让模型把已识别的事实写回；窗口内仍不收敛才判 timeout。
    mainTimer = setTimeout(() => {
      try {
        agent.inject?.(createUserMessage({
          content: [{
            type: "text",
            text: "【系统提示】本次执行时间即将耗尽，进入收尾结算窗口。请立即停止新的探测，"
              + "将已经验证的资产、观察或线索调用 submit_findings 落盘，并调用 report_progress 收尾以便后续续跑。",
          }],
          source: { kind: "user" },
        }));
      } catch { /* 注入失败不阻断结算窗口等待 */ }
      settleTimer = setTimeout(() => finish(null, "timeout"), SETTLE_WINDOW_MS);
      if (typeof settleTimer.unref === "function") settleTimer.unref();
    }, timeoutMs);
    if (typeof mainTimer.unref === "function") mainTimer.unref();
  });
}

/**
 * 等待运行收敛并核查真实 turn/end 终态：timeout、error、aborted 一律抛出带
 * runId / endReason 的结构化错误，防止上游把失败回合吞成 converged + done。
 */
async function awaitRunOutcome(ctx, run) {
  const waitOutcome = await waitForIdle(ctx, run.agent);
  const runId = run?.run?.runId ?? null;
  if (waitOutcome === "timeout") {
    const error = new Error(`driver: 运行 ${runId ?? "(unknown)"} 等待收敛超时`);
    error.code = "timeout";
    error.runId = runId;
    error.endReason = "timeout";
    throw error;
  }
  const turnEnd = extractLastTurnEnd(run.agent);
  if (turnEnd?.kind === "error") {
    const failure = turnEnd.error ?? {};
    const error = new Error(failure.message || "模型回合失败");
    error.code = failure.code ?? (failure.status === 429 ? "rate_limit" : "provider_error");
    if (failure.status !== undefined) error.status = failure.status;
    if (failure.retryAfterMs !== undefined) error.retryAfterMs = failure.retryAfterMs;
    error.runId = runId;
    error.endReason = formatTurnEndReason(turnEnd);
    throw error;
  }
  if (turnEnd?.kind === "aborted") {
    const cause = turnEnd.reason?.kind ?? "interrupted";
    const error = new Error(`模型回合被中止（${cause}）`);
    error.code = cause === "user" ? "user_cancel" : "interrupted";
    error.runId = runId;
    error.endReason = formatTurnEndReason(turnEnd);
    throw error;
  }
  return { ...run, endReason: formatTurnEndReason(turnEnd) };
}

/**
 * @param {{ service: object, adapter: object, ctx: object, logger?: object }} input
 */
export function createDriver({ service, adapter, ctx, logger = null } = {}) {
  if (!service || !adapter || !ctx) throw new Error("createDriver: 需要 service/adapter/ctx");
  const pctx = service.pctx;
  const log = logger ?? service.pctx?.logger ?? { info: () => {}, warn: () => {}, error: () => {} };

  /** 为每个项目分配隔离工作目录，防止 bash 产物与历史残留文件跨项目污染。 */
  function projectWorkDir(projectId) {
    const safe = String(projectId ?? "default").replace(/[^A-Za-z0-9._-]/g, "_");
    const dir = join(service.dataDir, "projects", safe, "work");
    try { mkdirSync(dir, { recursive: true }); } catch { /* 建目录失败时回退到 dataDir */ return service.dataDir; }
    return dir;
  }

  /** 待办 → 角色运行。只处理已接线且不需要额外参数的来源类型。 */
  /** planner 处理完用户消息后标记 handled，避免每轮 tick 重复入队。 */
  async function markMessageHandled(projectId, messageId) {
    const store = await service.ready;
    await store.runSerial((db) => {
      db.prepare("UPDATE messages SET status = 'handled' WHERE project_id = ? AND id = ? AND status IN ('received','processing')")
        .run(projectId, messageId);
    }).catch(() => {});
  }

  async function ensurePlannerTodosLoaded(projectId) {
    if (typeof service.loadPlannerTodoList === "function") {
      await service.loadPlannerTodoList(projectId).catch(() => {});
    }
  }

  async function runOrchestratorItem(projectId, item) {
    await ensurePlannerTodosLoaded(projectId);
    const found = await getMessage(pctx, { projectId, messageId: item.source_ref });
    const message = found?.message ?? found;
    if (!message) throw new Error(`driver: 待办引用的消息不存在：${item.source_ref}`);
    // 协调上下文：把当前可派发的意图一并给出（真实模型据此决定派发，无需猜编号）。
    const store = await service.ready;
    const open = await store.runSerial((db) => db
      .prepare(`SELECT id, question, status FROM intents
                 WHERE project_id = ? AND status IN ('proposed','queued') ORDER BY created_seq LIMIT 10`)
      .all(projectId));
    const intentLines = open.length > 0
      ? `\n待处理意图：\n${open.map((row) => `- 意图：${row.id}（${row.status}）${row.question}`).join("\n")}`
      : "\n当前没有待处理意图（可请求规划）。";
    const run = await adapter.start({
      commandId: driveRef(item),
      role: "planner",
      projectId,
      cwd: projectWorkDir(projectId),
      actor: "planner-driver",
      opening: `${String(message.content ?? "(空消息)")}${intentLines}${plannerTodoBlock(service, projectId)}`,
    });
    const outcome = await awaitRunOutcome(ctx, run);
    await markMessageHandled(projectId, item.source_ref);
    return outcome;
  }

  /** 规划请求 → Planner 原生运行（plan_runs.status=pending）。 */
  async function runPlannerItem(projectId, item) {
    await ensurePlannerTodosLoaded(projectId);
    const run = await adapter.start({
      commandId: driveRef(item),
      role: "planner",
      projectId,
      cwd: projectWorkDir(projectId),
      actor: "planner-driver",
      workRef: `plan_run:${item.source_ref}`,
      opening: `规划请求 ${item.source_ref}：请读取项目材料并提交计划（plan_run_id=${item.source_ref}）${plannerTodoBlock(service, projectId)}`,
    });
    return awaitRunOutcome(ctx, run);
  }

  /**
   * 规划心跳 → Planner 原生运行。与 plan_run 路径的区别是它没有 plan_run 编号：
   * 用途是「队列静止时让 Planner 重新审视探索地图」，是否产出新意图由 Planner 决定。
   */
  async function runPlannerHeartbeat(projectId, item) {
    await ensurePlannerTodosLoaded(projectId);
    const run = await adapter.start({
      commandId: driveRef(item),
      role: "planner",
      projectId,
      cwd: projectWorkDir(projectId),
      actor: "planner-driver",
      workRef: `heartbeat:${item.source_ref}`,
      opening: "规划心跳：当前没有待执行意图，也没有活跃执行。请读取资产树与最近观察，判断探索是否仍有未覆盖方向；"
        + "有则用 submit_plan 产出定向意图，没有则简短说明为何可以停止。"
        + plannerTodoBlock(service, projectId),
    });
    return awaitRunOutcome(ctx, run);
  }

  /**
   * 已租用的 Attempt → Worker 原生运行（attempt 模式绑定 attemptId+fencing）。
   *
   * ARTEX 对照（agent/worker.go:386-420）：意图与完成条件进 **system prompt**，
   * 而不是开机 user 消息——system 每次 run 重拼，长 run 里意图不会被 compaction
   * 压掉，续跑时也不依赖 transcript 是否还留着首消息。开机 user 消息只留一句
   * 启动指令（ARTEX 的 input 只剩 overview，意图在 sysBody 里）。
   */
  async function runWorkerItem(projectId, item) {
    const store = await service.ready;
    // 单次事务完成 attempt/intent/anchors/credentials 读取，替代原先 4 次独立 BEGIN IMMEDIATE。
    const loaded = await store.runSerial((db) => {
      const attempt = db
        .prepare("SELECT id, intent_id, fencing_token, status, worker_id FROM attempts WHERE project_id = ? AND id = ?")
        .get(projectId, item.source_ref);
      if (!attempt) return { attempt: null };
      if (attempt.status !== "leased" && attempt.status !== "running") {
        return { attempt, skipped: true };
      }
      const intent = db
        .prepare(`SELECT question, success_criteria, deliverables, target_asset_ids, basis_refs
                    FROM intents WHERE project_id = ? AND id = ?`)
        .get(projectId, attempt.intent_id);
      const anchorsBlock = renderAnchorsBlock(db, {
        projectId,
        targetAssetIds: parseIdList(intent?.target_asset_ids),
        basisRefs: parseIdList(intent?.basis_refs),
      });
      const credentialsBlock = renderCredentialsBlock(db, { projectId });
      return { attempt, intent, anchorsBlock, credentialsBlock, skipped: false };
    });
    const { attempt } = loaded;
    if (!attempt) throw new Error(`driver: Attempt 不存在：${item.source_ref}`);
    if (loaded.skipped) {
      return { skipped: true, reason: `attempt 状态 ${attempt.status}` };
    }
    const { intent, anchorsBlock, credentialsBlock } = loaded;
    let deliverables = [];
    try {
      const parsed = intent?.deliverables ? JSON.parse(intent.deliverables) : [];
      if (Array.isArray(parsed)) deliverables = parsed;
    } catch { deliverables = []; }
    const intentBlock = buildWorkerIntentBlock({
      intentId: attempt.intent_id,
      question: intent?.question,
      successCriteria: intent?.success_criteria,
      deliverables,
      anchorsBlock,
      credentialsBlock,
    });
    const run = await adapter.start({
      commandId: driveRef(item),
      role: "worker",
      projectId,
      cwd: projectWorkDir(projectId),
      actor: attempt.worker_id ?? "worker-driver",
      workRef: `attempt:${attempt.id}`,
      attemptId: attempt.id,
      fencingToken: attempt.fencing_token,
      // 意图进 system（见 intentBlock 的注释）；开机 user 只留启动指令。
      runContext: { intentBlock },
      opening: `执行上面 system 里的意图 ${attempt.intent_id}：只做它、只产生事实/资产/漏洞，做完即停。`,
    });
    try {
      return await awaitRunOutcome(ctx, run);
    } finally {
      service.clearRunContext?.(run.agent);
    }
  }

  /** 漏洞报告撰写 → Reporter 原生运行（report_request 来源）。 */
  async function runReporterItem(projectId, item) {
    const run = await adapter.start({
      commandId: driveRef(item),
      role: "reporter",
      projectId,
      cwd: projectWorkDir(projectId),
      actor: "reporter-driver",
      workRef: `report:${item.source_ref}`,
      opening: `为漏洞 ${item.source_ref} 撰写详细报告：请读取该漏洞的完整证据与关联记录，按报告结构写成 Markdown 并保存。`,
    });
    return awaitRunOutcome(ctx, run);
  }

  /** 独立 PoC 复验 → Verifier 原生运行（verification_job 来源）。 */
  async function runVerifierItem(projectId, item) {
    const store = await service.ready;
    const loaded = await store.runSerial((db) => {
      const job = db
        .prepare(`SELECT id, subject_id, subject_kind, evidence_manifest_id, policy_id, policy_version, status
                    FROM verification_jobs WHERE project_id = ? AND id = ?`)
        .get(projectId, item.source_ref);
      if (!job || job.status === "completed" || job.status === "superseded") return { job };
      const vuln = db
        .prepare("SELECT id, title, vuln_type, severity, status, review, location FROM vulnerabilities WHERE project_id = ? AND id = ?")
        .get(projectId, job.subject_id);
      const credsBlock = renderCredentialsBlock(db, { projectId });
      return { job, vuln, credsBlock };
    });
    const { job, vuln, credsBlock } = loaded;
    if (!job) return { skipped: true, reason: `验证任务不存在：${item.source_ref}` };
    if (job.status === "completed" || job.status === "superseded") {
      return { skipped: true, reason: `验证任务已终态：${job.status}` };
    }
    const opening = [
      `请对以下漏洞执行**独立 PoC 复验**并调用 submit_verification_result 提交裁定：`,
      `- 验证任务（job_id）：${job.id}`,
      `- 证据清单（reviewed_manifest_id）：${job.evidence_manifest_id}`,
      `- 验证策略：${job.policy_id}@${job.policy_version}`,
      `- 待核实对象（subject_id）：${job.subject_id}（${job.subject_kind}）`,
      vuln ? `- 漏洞标题：${vuln.title}（${vuln.vuln_type} / ${vuln.severity}）` : null,
      vuln?.location ? `- 触发位置：${vuln.location}` : null,
      ``,
      `步骤：先用 read_record 读取 ${job.subject_id} 与其关联证据，再用 http_request 独立重放 PoC（如需认证可用共享凭据池中的 credential_id），最后调用 submit_verification_result(job_id="${job.id}", outcome=..., checks=[{name:"evidence_reviewed", passed:true, note:"..."}, {name:"poc_replay", passed:..., note:"..."}], limitations="...", evidence_refs=[...])。`,
      credsBlock ? `\n${credsBlock}` : null,
    ].filter((line) => line !== null).join("\n");
    const run = await adapter.start({
      commandId: driveRef(item),
      role: "verifier",
      projectId,
      cwd: projectWorkDir(projectId),
      actor: "verifier-driver",
      workRef: `verification_job:${job.id}`,
      opening,
    });
    return awaitRunOutcome(ctx, run);
  }

  /** 新意图到达 → 规划者读取态势并决定是否补意图/派发。 */
  async function runPlannerIntent(projectId, item) {
    await ensurePlannerTodosLoaded(projectId);
    const store = await service.ready;
    const intent = await store.runSerial((db) => db
      .prepare("SELECT id, question, status FROM intents WHERE project_id = ? AND id = ?")
      .get(projectId, item.source_ref));
    const run = await adapter.start({
      commandId: driveRef(item),
      role: "planner",
      projectId,
      cwd: projectWorkDir(projectId),
      actor: "planner-driver",
      workRef: `intent:${item.source_ref}`,
      opening: `新的可执行意图已到达，请读取态势后决定：直接派发执行、补充新的探索方向，或说明为何暂不推进。\n意图：${item.source_ref}（${intent?.status ?? "proposed"}）${intent?.question ?? ""}`
        + plannerTodoBlock(service, projectId),
    });
    return awaitRunOutcome(ctx, run);
  }

  /** 新意图到达 → 主 agent 处理（保留：人机接口仅在被明确指派时使用）。 */
  async function runOrchestratorIntent(projectId, item) {
    await ensurePlannerTodosLoaded(projectId);
    const run = await adapter.start({
      commandId: driveRef(item),
      role: "planner",
      projectId,
      cwd: projectWorkDir(projectId),
      actor: "planner-driver",
      // work_ref 让调度器能看出「这个意图刚被协调过」，否则同一意图每 5s 重新入队。
      workRef: `intent:${item.source_ref}`,
      opening: `新的可派发意图已到达，请处理。\n待处理意图：\n- 意图：${item.source_ref}`
        + plannerTodoBlock(service, projectId),
    });
    return awaitRunOutcome(ctx, run);
  }

  /** 新 Worker 汇报到达 → 协调器处理回执，并按发现决定是否调整计划。 */
  async function runOrchestratorReport(projectId, item) {
    await ensurePlannerTodosLoaded(projectId);
    const store = await service.ready;
    const report = await store.runSerial((db) => db
      .prepare(`SELECT id, intent_id, attempt_id, kind, actual_outcome, execution_status,
                       handling_status, created_at
                  FROM worker_reports WHERE project_id = ? AND id = ?`)
      .get(projectId, item.source_ref));
    if (!report) throw new Error(`driver: Worker 汇报不存在：${item.source_ref}`);
    if (report.handling_status !== "pending") {
      return { skipped: true, reason: `汇报处理状态 ${report.handling_status}` };
    }
    const intentRow = await store.runSerial((db) => db
      .prepare("SELECT status FROM intents WHERE project_id = ? AND id = ?")
      .get(projectId, report.intent_id));
    // 有限就绪批消费（Bounded Ready-Drain）：不等待凑批，顺手附带当前已就绪的最多 3 份其它 pending 汇报，
    // 减少并发波次下 Planner 串行冷启动次数；仅被 Planner 实际处理掉的汇报才会在结束后核销待办。
    const extraReports = await store.runSerial((db) => db
      .prepare(`SELECT id, intent_id, attempt_id, kind, actual_outcome, execution_status
                  FROM worker_reports
                 WHERE project_id = ? AND handling_status = 'pending' AND id != ?
                 ORDER BY created_seq LIMIT 3`)
      .all(projectId, report.id));
    const reviewHint = intentRow?.status === "awaiting_review"
      ? "该意图当前处于 awaiting_review（未声明交付物），请在 submit_decision 中附带 transition_intent（action=resolve 或 requeue）决定收口或重派。"
      : "";
    const extraBlock = extraReports.length > 0
      ? [
          "",
          "同时已就绪的其它 Worker 汇报（可一并读取并在同轮规划/handle_report 中处置，未处理的将保留到下一轮）：",
          ...extraReports.map((r) => `- ${r.id}（${r.kind}，意图 ${r.intent_id}，${r.execution_status || "未提供"}）：${String(r.actual_outcome || "未提供").slice(0, 120)}`),
        ].join("\n")
      : "";
    const run = await adapter.start({
      commandId: driveRef(item),
      role: "planner",
      projectId,
      cwd: projectWorkDir(projectId),
      actor: "planner-driver",
      workRef: `worker_report:${report.id}`,
      opening: [
        "新的 Worker 汇报待协调。请读取汇报及关联记录，提交协调决定，并用 handle_report 落回执；",
        "若新发现形成当前计划未覆盖的方向，可在同一决定中 request_planning。",
        reviewHint,
        `- 汇报：${report.id}（${report.kind}）`,
        `- 意图：${report.intent_id}（当前状态：${intentRow?.status ?? "未知"}）`,
        `- Attempt：${report.attempt_id}`,
        `- 执行状态：${report.execution_status || "未提供"}`,
        `- 结果摘要：${report.actual_outcome || "未提供"}`,
        extraBlock,
      ].filter(Boolean).join("\n") + plannerTodoBlock(service, projectId),
    });
    const outcome = await awaitRunOutcome(ctx, run);
    if (extraReports.length > 0) {
      // 只把在数据库里确实已被 Planner 处置（不再是 pending）的附带汇报对应待办标为 done。
      const handledIds = await store.runSerial((db) => db
        .prepare(`SELECT id FROM worker_reports
                   WHERE project_id = ? AND id IN (${extraReports.map(() => "?").join(",")})
                     AND handling_status != 'pending'`)
        .all(projectId, ...extraReports.map((r) => r.id))
        .map((r) => r.id));
      if (handledIds.length > 0) {
        await store.runSerial((db) => {
          const ts = new Date().toISOString();
          for (const rid of handledIds) {
            db.prepare(
              `UPDATE runtime_work_items SET status = 'done', updated_at = ?
                WHERE project_id = ? AND role = 'planner' AND source_kind = 'worker_report'
                  AND source_ref = ? AND status = 'pending'`,
            ).run(ts, projectId, rid);
          }
        }).catch(() => {});
      }
    }
    return outcome;
  }

  /** 未覆盖资产分支 → 协调器请求定向规划或持久化搁置决定。 */
  async function runOrchestratorCoverageGap(projectId, item) {
    await ensurePlannerTodosLoaded(projectId);
    const store = await service.ready;
    const asset = await store.runSerial((db) => db.prepare(
      `SELECT a.id, a.parent_asset_id, a.asset_type, a.canonical_key, a.original_input,
              a.scope_status, p.asset_type AS parent_type, p.canonical_key AS parent_key,
              (SELECT COUNT(*) FROM assets c
                WHERE c.project_id = a.project_id AND c.parent_asset_id = a.id
                  AND c.merged_into IS NULL) AS child_count
         FROM assets a LEFT JOIN assets p
           ON p.project_id = a.project_id AND p.id = a.parent_asset_id
        WHERE a.project_id = ? AND a.id = ? AND a.merged_into IS NULL`,
    ).get(projectId, item.source_ref));
    if (!asset) return { skipped: true, reason: "资产已不存在或已合并" };
    const disposition = await store.runSerial((db) => ({
      covered: db.prepare(
        `SELECT 1 AS hit FROM intent_target_assets
          WHERE project_id = ? AND asset_id = ? LIMIT 1`,
      ).get(projectId, asset.id) !== undefined,
      historicallyCovered: db.prepare(
        `SELECT 1 AS hit FROM relations history
          WHERE history.project_id = ? AND history.relation_type = 'targets'
            AND history.to_id = ?
            AND history.from_id IN (SELECT id FROM intents WHERE project_id = ?)
          LIMIT 1`,
      ).get(projectId, asset.id, projectId) !== undefined,
      shelved: db.prepare(
        `WITH RECURSIVE descendants(id, activity_seq) AS (
           SELECT id, created_seq FROM assets WHERE project_id = ? AND id = ?
           UNION ALL
           SELECT child.id, child.created_seq FROM descendants d
             JOIN assets child ON child.parent_asset_id = d.id
            WHERE child.project_id = ? AND child.merged_into IS NULL
         )
         SELECT 1 AS hit FROM branch_shelving
          WHERE project_id = ? AND branch_id = ? AND branch_kind = 'asset'
            AND status = 'shelved'
            AND created_seq >= (SELECT MAX(activity_seq) FROM descendants)
          LIMIT 1`,
      ).get(projectId, asset.id, projectId, projectId, asset.id) !== undefined,
    }));
    if (disposition.covered || disposition.historicallyCovered || disposition.shelved || asset.scope_status === "denied") {
      return { skipped: true, reason: disposition.covered || disposition.historicallyCovered ? "资产已有意图覆盖历史" : disposition.shelved ? "资产分支已搁置" : "资产已拒绝授权" };
    }
    const run = await adapter.start({
      commandId: driveRef(item),
      role: "planner",
      projectId,
      cwd: projectWorkDir(projectId),
      actor: "planner-driver",
      workRef: `coverage_gap:${asset.id}`,
      opening: [
        "资产树出现了从未被任何意图锚定的新分支，当前执行波次已经静止。请先读取该资产及关联证据，然后二选一处置：",
        "1. 值得继续：用 submit_decision 的 request_planning 请求 Planner 为该分支生成定向意图，并在 record_refs 中引用资产编号；",
        "2. 暂不继续：用 shelve_branch 持久化原因、范围与重新考虑条件（branch_kind=asset）。",
        "不要仅记录普通文本，否则该覆盖缺口会在冷却后再次进入协调队列。",
        `- 资产：${asset.id}（${asset.asset_type}）${asset.canonical_key}`,
        `- 父节点：${asset.parent_asset_id}（${asset.parent_type || "未知"}）${asset.parent_key || ""}`,
        `- 范围状态：${asset.scope_status}`,
        `- 直接子节点数：${asset.child_count}`,
        `- 原始登记：${asset.original_input}`,
      ].join("\n") + plannerTodoBlock(service, projectId),
    });
    const outcome = await awaitRunOutcome(ctx, run);
    const handled = await store.runSerial((db) => {
      const covered = db.prepare(
        `SELECT 1 AS hit FROM intent_target_assets
          WHERE project_id = ? AND asset_id = ? LIMIT 1`,
      ).get(projectId, asset.id) !== undefined;
      const shelved = db.prepare(
        "SELECT 1 AS hit FROM branch_shelving WHERE project_id = ? AND branch_id = ? AND branch_kind = 'asset' AND status = 'shelved' LIMIT 1",
      ).get(projectId, asset.id) !== undefined;
      const planning = db.prepare(
        "SELECT 1 AS hit FROM plan_runs WHERE project_id = ? AND created_at >= ? LIMIT 1",
      ).get(projectId, run.run.createdAt) !== undefined;
      return { covered, shelved, planning };
    });
    const gapOutcome = handled.covered ? "covered"
      : handled.shelved ? "shelved"
        : handled.planning ? "planning_requested"
          : "unresolved";
    await recordCoverageGapHandled(pctx, {
      projectId,
      assetId: asset.id,
      runId: run.run.runId,
      outcome: gapOutcome,
      actor: "planner-driver",
    });
    return outcome;
  }

  // 顺序即优先级：worker 执行排最前。此前 planner/worker_report 在最前，
  // 汇报持续涌入时每轮都被它占满，积压的 32 个执行永远轮不到派发。
  const HANDLERS = {
    "worker/attempt": runWorkerItem,
    "verifier/verification_job": runVerifierItem,
    "planner/user_message": runOrchestratorItem,
    "planner/intent": runPlannerIntent,
    "planner/plan_run": runPlannerItem,
    "planner/heartbeat": runPlannerHeartbeat,
    "reporter/report_request": runReporterItem,
    "planner/coverage_gap": runOrchestratorCoverageGap,
    "planner/worker_report": runOrchestratorReport,
  };

  /** 近期仍在跑的同类运行数：单个项目同一时刻只允许一个协调器，避免待办风暴叠出并行运行。 */
  async function recentActiveRuns(projectId, role, windowMinutes = 15) {
    const store = await service.ready;
    const cutoff = new Date(Date.now() - windowMinutes * 60_000).toISOString();
    const row = await store.runSerial((db) => db
      .prepare(`SELECT COUNT(*) AS c FROM agent_runs
                 WHERE project_id = ? AND role = ? AND status = 'running'
                   AND started_at IS NOT NULL
                   AND started_at > ?`)
      .get(projectId, role, cutoff));
    return row?.c ?? 0;
  }

  /** 项目级 worker 并行上限：跟随 resource_policy.max_active_attempts（≥3 兜底）。 */
  async function workerParallelLimit(projectId) {
    try {
      const store = await service.ready;
      const row = await store.runSerial((db) => db
        .prepare("SELECT resource_policy FROM projects WHERE id = ?").get(projectId));
      const policy = row?.resource_policy ? JSON.parse(row.resource_policy) : {};
      const configured = Number.isInteger(policy.max_active_attempts) && policy.max_active_attempts > 0
        ? policy.max_active_attempts
        : null;
      return Math.min(MAX_ACTIVE_ATTEMPTS, Math.max(3, configured ?? DEFAULT_ACTIVE_ATTEMPTS));
    } catch {
      return DEFAULT_ACTIVE_ATTEMPTS;
    }
  }

  /** 仍在运行的 worker 运行的 work_ref 集合：防止同一 attempt 被重复拉起叠运行。 */
  async function activeWorkerWorkRefs(projectId) {
    const store = await service.ready;
    const rows = await store.runSerial((db) => db
      .prepare("SELECT work_ref FROM agent_runs WHERE project_id = ? AND role = 'worker' AND status = 'running'")
      .all(projectId));
    return new Set(rows.map((row) => row.work_ref).filter(Boolean));
  }

  // 进程级 AIMD 并发控制器：按真实 Endpoint 聚合（跨项目共享 API 额度，避免 429 互殴）。
  const AIMD_MAX_CONCURRENCY = 16;
  const AIMD_MIN_CONCURRENCY = 2;
  const aimdPool = new Map(); // throttleKey -> { cap: number, inFlight: number }
  const aimdWaiters = new Map(); // throttleKey -> Set<`${projectId}:${role}`>
  function aimdState(key) {
    let entry = aimdPool.get(key);
    if (!entry) {
      entry = { cap: AIMD_MAX_CONCURRENCY, inFlight: 0 };
      aimdPool.set(key, entry);
    }
    return entry;
  }
  function noteAimdWaiting(throttleKey, projectId, role) {
    let set = aimdWaiters.get(throttleKey);
    if (!set) {
      set = new Set();
      aimdWaiters.set(throttleKey, set);
    }
    set.add(`${projectId}:${role}`);
  }
  function wakeAimdWaiters(throttleKey) {
    const set = aimdWaiters.get(throttleKey);
    if (!set || set.size === 0) return;
    aimdWaiters.delete(throttleKey);
    for (const pair of set) {
      const idx = pair.lastIndexOf(":");
      if (idx <= 0) continue;
      const pid = pair.slice(0, idx);
      const r = pair.slice(idx + 1);
      try { service.notifyWake?.(pid, [r]); } catch { /* 唤醒失败不影响后续兜底 */ }
    }
  }
  async function resolveThrottleKey(projectId, role) {
    const resolved = await service.resolveEndpointKey?.(projectId, role).catch(() => null);
    return resolved || `${projectId}/${role}/driver`;
  }

  /**
   * 处理指定项目的待办（一次调用处理一轮，可安全重复）。
   * worker 按项目并发上限并行驱动；其余角色串行，协调器保持单飞。
   * @returns {{ handled: number, failed: number, skipped: number }}
   */
  async function processItem(projectId, role, item, ownerGeneration, result) {
    const handler = HANDLERS[`${role}/${item.source_kind}`];
    if (!handler) { result.skipped += 1; return "skipped"; }
    const providerKey = `${projectId}/${role}/driver`;
    const throttleKey = await resolveThrottleKey(projectId, role);
    const pool = aimdState(throttleKey);
    pool.inFlight += 1;
    try {
      const started = await handler(projectId, item);
      // 自然终态收口：落真实 turn/end reason，避免把错误回合记成 converged。
      if (started?.run?.runId) {
        await adapter.finish(started.run.runId, { reason: started.endReason ?? "converged" });
        await recordProviderSuccess(pctx, providerKey).catch(() => {});
        if (throttleKey !== providerKey) {
          await recordProviderSuccess(pctx, throttleKey).catch(() => {});
        }
        // AIMD 加性恢复：成功完成一次运行，并发上限 +1（至多 16）。
        pool.cap = Math.min(AIMD_MAX_CONCURRENCY, pool.cap + 1);
      }
      await completeWorkItem(pctx, { itemId: item.id, ownerGeneration, status: "done" });
      result.handled += 1;
      return "handled";
    } catch (error) {
      if (error?.runId) {
        if (error?.code === "timeout") {
          // 超时必须真正取消底层 Agent 与在途流/子进程，否则后台继续运行造成僵尸双跑。
          await adapter.cancel(error.runId, { cause: "timeout" }).catch(() => {});
        } else {
          const failReason = error.endReason ?? `error:${String(error?.code ?? "unknown").toLowerCase()}`;
          await adapter.finish(error.runId, { reason: failReason }).catch(() => {});
        }
      }
      log.warn?.(
        `exploration-driver: ${role}/${item.source_kind} (${item.id}) 失败 [${error?.code ?? "unknown"}]: ${String(error?.message ?? error).slice(0, 400)}`,
      );
      const classification = classifyFailure({
        code: error?.code,
        status: error?.status,
        message: error?.message,
      });
      if (classification.domain === "provider") {
        // 模型不可用：写入配置级退避并放回待办（不消耗方向预算）。
        const errorKind = classification.needsUser
          ? String(error?.code || "auth_error").toLowerCase()
          : String(error?.code || (error?.status === 429 ? "rate_limit" : "provider_error")).toLowerCase();
        const retryAfterMs = Number.isFinite(error?.retryAfterMs) ? error.retryAfterMs : null;
        const recorded = await recordProviderFailure(pctx, providerKey, errorKind, { retryAfterMs }).catch(() => null);
        if (throttleKey !== providerKey) {
          await recordProviderFailure(pctx, throttleKey, errorKind, { retryAfterMs }).catch(() => null);
        }
        // AIMD 乘性降半：发生限流或通道超时时减半并发槽位，避免多项目齐发雪崩。
        if (!classification.needsUser) {
          pool.cap = Math.max(AIMD_MIN_CONCURRENCY, Math.floor(pool.cap / 2));
        }
        const next = recorded?.next_retry_at
          ?? new Date(Date.now() + (recorded?.needs_user ? 5 * 60_000 : RETRY_DELAY_MS)).toISOString();
        await releaseWorkItem(pctx, { itemId: item.id, ownerGeneration, nextEligibleAt: next });
        log.warn?.(`exploration-driver: ${role} 待办因模型不可用（${errorKind}）延后至 ${next}`);
      } else if (classification.domain === "control") {
        // 控制类中止（如用户取消）：不再重试，避免反复重放已取消任务。
        await completeWorkItem(pctx, { itemId: item.id, ownerGeneration, status: "done" });
        log.info?.(`exploration-driver: ${role} 待办因控制中止结束：${error?.message ?? String(error)}`);
      } else {
        // 其他失败：放回并短退避（方向预算由业务侧按 failure domain 记）。
        await releaseWorkItem(pctx, {
          itemId: item.id,
          ownerGeneration,
          nextEligibleAt: new Date(Date.now() + RETRY_DELAY_MS).toISOString(),
        });
        log.error?.(`exploration-driver: ${role} 待办执行失败：${error?.message ?? String(error)}`);
      }
      result.failed += 1;
      // 不向调用方抛出：并行分支里一个失败不应中断其它待办的处理。
      return "failed";
    } finally {
      pool.inFlight = Math.max(0, pool.inFlight - 1);
      if (pool.inFlight < pool.cap) {
        wakeAimdWaiters(throttleKey);
      }
    }
  }

  async function roleInBackoff(projectId, role) {
    const backoff = await providerInBackoff(pctx, `${projectId}/${role}/driver`).catch(() => ({ in_backoff: false }));
    if (backoff?.in_backoff) return true;
    const throttleKey = await resolveThrottleKey(projectId, role);
    if (throttleKey !== `${projectId}/${role}/driver`) {
      const epBackoff = await providerInBackoff(pctx, throttleKey).catch(() => ({ in_backoff: false }));
      if (epBackoff?.in_backoff) return true;
    }
    const pool = aimdState(throttleKey);
    if (pool.inFlight >= pool.cap) {
      noteAimdWaiting(throttleKey, projectId, role);
      return true;
    }
    return false;
  }

  async function runOnce(projectId, ownerGeneration) {
    const result = { handled: 0, failed: 0, skipped: 0 };

    const backoffByRole = new Map();
    const isBackedOff = async (role) => {
      if (!backoffByRole.has(role)) backoffByRole.set(role, await roleInBackoff(projectId, role));
      return backoffByRole.get(role);
    };

    const branchTasks = [];
    for (const key of Object.keys(HANDLERS)) {
      const [role] = key.split("/");
      // 模型处于退避期：不认领该角色待办，阻断 429/5xx 重试风暴。
      if (await isBackedOff(role)) continue;
      // 规划者单飞：同一轮内只允许一个 planner 分支执行，避免多个来源同时唤起。
      if (role === "planner" && (await recentActiveRuns(projectId, role)) > 0) continue;
      if (role === "worker") {
        const limit = await workerParallelLimit(projectId);
        const claimed = await claimWorkItems(pctx, { projectId, role, ownerGeneration, limit });
        if (claimed.items.length === 0) continue;
        const activeWorkRefs = await activeWorkerWorkRefs(projectId);
        const driving = [];
        for (const item of claimed.items) {
          if (activeWorkRefs.has(`attempt:${item.source_ref}`)) {
            // 该 attempt 已有活跃运行：不重复拉起，待办记完成（调度器会继续补位）。
            await completeWorkItem(pctx, { itemId: item.id, ownerGeneration, status: "done" });
            result.skipped += 1;
            continue;
          }
          driving.push(processItem(projectId, role, item, ownerGeneration, result));
        }
        // worker 内部并行，但作为独立分支挂到 branchTasks（不阻塞 planner 收敛）。
        if (driving.length > 0) branchTasks.push(Promise.all(driving));
        continue;
      }
      // 各角色分支独立并发：慢角色（如 planner 等模型 10 分钟）不阻塞
      // worker 执行——此前串行导致积压的 16 个执行永远轮不到。
      const branch = (async () => {
        const claimed = await claimWorkItems(pctx, {
          projectId, role, ownerGeneration, limit: role === "planner" ? 1 : 3,
        });
        for (const item of claimed.items) {
          await processItem(projectId, role, item, ownerGeneration, result);
        }
      })();
      branchTasks.push(branch);
    }
    if (branchTasks.length > 0) await Promise.all(branchTasks);
    // 自我推进：本轮驱动完成后请求下一轮调度。没有这一步，队列里剩余的待办
    // 要等下一个 tick 才被看到，长任务串行时吞吐会被 tick 间隔拖慢。
    try { service.scheduler?.kick?.("driver_done", { projectId }); } catch { /* 未装配 scheduler 时忽略 */ }
    return result;
  }

  /**
   * 常驻协程入口：认领并处理指定角色的一个待办。
   *
   * 与 runOnce 的区别：只处理一个待办就返回，由调用方（project-loops）决定
   * 何时再调用。这样每个角色在自己的协程里独立循环，慢角色不阻塞其他角色
   * （对齐 ARTEX plannerLoop/workerLoop 的结构）。
   *
   * @returns {Promise<boolean>} true 表示处理了一个待办；false 表示当前无可领任务。
   */
  async function driveOne(projectId, ownerGeneration, { role, name }) {
    // 模型处于退避期：暂不认领待办，避免限流期间循环空跑。
    if (await roleInBackoff(projectId, role)) return false;
    // planner 单飞：已有活跃 planner 运行时不重复拉起。
    if (role === "planner" && (await recentActiveRuns(projectId, role)) > 0) return false;

    const limit = role === "worker" ? 1 : 1;
    const claimed = await claimWorkItems(pctx, { projectId, role, ownerGeneration, limit });
    if (claimed.items.length === 0) return false;

    const result = { handled: 0, failed: 0, skipped: 0 };
    for (const item of claimed.items) {
      // worker 防重复：该 attempt 已有活跃运行时不重复拉起。
      if (role === "worker") {
        const refs = await activeWorkerWorkRefs(projectId);
        if (refs.has(`attempt:${item.source_ref}`)) {
          await completeWorkItem(pctx, { itemId: item.id, ownerGeneration, status: "done" });
          result.skipped += 1;
          continue;
        }
      }
      await processItem(projectId, role, item, ownerGeneration, result);
    }
    if (result.failed > 0) log.warn?.(`exploration-driver: ${name} 处理失败 ${result.failed} 项`);
    if (result.handled > 0) {
      try { service.scheduler?.kick?.(`${role}_done`, { projectId }); } catch { /* 未装配 scheduler 时忽略 */ }
    }
    return result.handled > 0 || result.skipped > 0;
  }

  return { runOnce, driveOne };
}
