/**
 * NativeAgentAdapter —— 报告 6.2 拟议四方法的真实对应物（T10 原生段）。
 *
 * 对照契约第二章映射表逐项落实（port/docs/native-integration-contract.md 第二章 3/5/6）：
 *   - start  → ctx.agents.create/resume（agent/src/index.ts:410,434）；
 *   - inspect → ctx.sessionQuery.observeSession（session-query/src/index.ts:140）；
 *   - cancel  → 进程内 agent.cancel({kind:cause})（runtime-types.ts:212）；run 状态
 *     running 但 agent 不在本进程（崩溃/重启）时经 ctx.agents.resume（agent-loop/
 *     src/index.ts:752-800，含 interrupted closer 修复）拉起再取消；
 *   - events  → ctx.on('session/event')（core/session/src/index.ts:43-85）按 sessionId
 *     过滤包装 AsyncIterable，游标=seq；流内 seq 必须连续，跳号即流错误
 *     （session-controller/src/history/listener.ts:111-125 的 seq-gap 语义）。
 *
 * 运行身份（契约第二章 2 的名词修正）：宿主没有 run/thread 实体，agent_runs 的
 * sessionId 就是原生运行身份。agent_runs.runId 是业务运行号（域层 allocateRunSeq
 * 分配，RUN-<n>），sessionId 由适配器按 runId 确定性派生（explore-RUN-<n>）——
 * 确定性派生是幂等启动的关键：登记与 create 之间崩溃后，重放同 commandId 得到同
 * runId → 同 sessionId → agents.get 可判定是否已创建。markRunStarted 落库后
 * sessionId 以持久列（native_session_id）为准。
 *
 * origin 契约修正（裁决 A，port/docs/port-t10-t08-notes.md §1）：会话头 origin 仅接受
 * 'subagent'/undefined（core/session/src/index.ts:126-127，创建与恢复共用同一验证器），
 * 自定义 origin 在宿主当前契约下不可落盘。角色身份锚点 = 会话头 agentPreset
 * （exploration-* 预设 id）+ agent_runs 映射（session_id ↔ role/actor/attempt）；
 * 适配器显式不传 meta.origin，并在测试锁死「origin undefined + agentPreset 落盘」。
 *
 * 绑定：start 每次现读 model-bindings（configuration_revision 变化后新 run 即用新绑定）
 * 并转 AgentOptions{provider, model, reasoningEffort, maxTokens}。
 */
import { SessionId } from "@deepseek-ai/dsh-session";
import { createUserMessage } from "@deepseek-ai/dsh-llm";

import {
  cancelRun,
  markRunEnded,
  markRunStarted,
  readRun,
  registerPlannedRun,
} from "@deepseek-ai/exploration-domain/lib/store/runs.mjs";
import {
  getRoleModelBinding,
  setRoleModelBinding,
} from "@deepseek-ai/exploration-domain/lib/store/model-bindings.mjs";
import {
  clearStreamPartial,
  upsertStreamPartial,
} from "@deepseek-ai/exploration-domain/lib/store/stream-partials.mjs";
import { buildContextEnvelope } from "@deepseek-ai/exploration-domain/lib/store/context-envelope.mjs";
import { renderPolicyBlock } from "@deepseek-ai/exploration-domain/lib/store/ref-briefs.mjs";

/** 业务错误（机器可区分码；对齐报告 6.2 回执面）。 */
function adapterError(code, message) {
  const error = new Error(message);
  error.name = "AdapterError";
  error.code = code;
  return error;
}

/** 域层行视图（snake_case）→ 适配器视图（camelCase，runId/sessionId 双名并存）。 */
function toRunView(row) {
  if (!row) return undefined;
  return {
    runId: row.id,
    sessionId: row.native_session_id,
    projectId: row.project_id,
    role: row.role,
    actorId: row.actor_id,
    workRef: row.work_ref,
    status: row.status,
    generation: row.generation,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    endReason: row.end_reason,
    createdAt: row.created_at,
  };
}

/**
 * planner 跨唤醒待办 → system prompt 段（ARTEX planner.go:127-145
 * renderPlannerTodos 的逐字对照：同一套 ☐/▶/✔ 标记、同一句推进纪律）。
 *
 * 为什么要有它：每次唤醒是全新会话（无历史），共享的待办让 planner 把一条串行
 * 利用链「记一次、多轮按依赖逐步派发」，而不是把整条链在一轮里前置展开。没有它，
 * 串行链在事件驱动 + 无状态会话的结构下必然丢。
 */
export function renderPlannerTodos(items) {
  if (!Array.isArray(items) || items.length === 0) return "";
  const marker = { pending: "☐", in_progress: "▶", completed: "✔" };
  const lines = items
    .map((item) => `  ${marker[item?.status] ?? "☐"} ${String(item?.content ?? "").trim()}`)
    .filter((line) => line.trim() !== "☐");
  if (lines.length === 0) return "";
  return [
    "",
    "",
    "【你的规划待办（跨唤醒保留，上一轮你写的）】：",
    ...lines,
    "据此推进：只对【前置步骤已完成 / 其依赖的 fact 已存在】的下一步派意图；用 todo_write 更新清单"
      + "（把已被 fact 满足的步骤标 completed）。不要重复派已在清单里 pending/in_progress 的步骤。",
  ].join("\n");
}

/** runId → sessionId 的确定性派生（崩溃窗口重放的幂等锚点）。 */
function sessionIdForRun(run) {
  return run.sessionId ?? `explore-${run.runId}`;
}

/** 绑定视图 → AgentOptions（缺省 undefined 让宿主用默认模型）。 */
function toAgentOptions(binding, providerKey = null) {
  if (!binding) return undefined;
  const options = {};
  const provider = providerKey ?? binding.provider;
  if (provider) options.provider = provider;
  if (binding.model) options.model = binding.model;
  const source = binding.options ?? {};
  if (source.reasoningEffort !== undefined) options.reasoningEffort = source.reasoningEffort;
  if (source.maxTokens !== undefined) options.maxTokens = source.maxTokens;
  return Object.keys(options).length > 0 ? options : undefined;
}

/** 读取 agent 会话日志中最近一条 turn/end 的 reason（不存在时返回 null）。 */
export function extractLastTurnEnd(agent) {
  const session = agent?.session;
  if (!session) return null;
  try {
    const raw = typeof session.snapshotEvents === "function"
      ? session.snapshotEvents()
      : typeof session.events === "function"
        ? session.events()
        : session.log;
    const events = Array.isArray(raw) ? raw : [...(raw ?? [])];
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const event = events[i];
      if (event?.type === "turn/end") return event.data?.reason ?? null;
    }
  } catch {
    /* 读取会话事件失败时退回 null，由调用方按未知终态处理 */
  }
  return null;
}

/** 把 turn/end reason 格式化为 agent_runs.end_reason 落库字符串。 */
export function formatTurnEndReason(reason) {
  if (!reason || typeof reason !== "object") return "converged";
  if (reason.kind === "error") {
    const code = reason.error?.code ?? reason.error?.status ?? "unknown";
    return `error:${String(code).toLowerCase()}`;
  }
  if (reason.kind === "aborted") {
    const cause = reason.reason?.kind ?? "unknown";
    return `aborted:${String(cause).toLowerCase()}`;
  }
  if (typeof reason.kind === "string" && reason.kind !== "") return reason.kind;
  return "converged";
}

export class NativeAgentAdapter {
  /**
   * @param {{ ctx: object, service: object, roles?: Record<string, { preset: string }> }} input
   * ctx —— dsh 根上下文（agents/sessionQuery/on）；service —— exploration 运行时
   * （bind 与 domain 面）；roles —— 角色 → 预设 id（默认四角色预设）。
   */
  constructor({ ctx, service, roles } = {}) {
    if (ctx === undefined || service === undefined) {
      throw new Error("NativeAgentAdapter: 需要 ctx 与 exploration service");
    }
    this.ctx = ctx;
    this.service = service;
    this.roles = roles ?? {
      main: { preset: "exploration-main" },
      goals: { preset: "exploration-goals" },
      planner: { preset: "exploration-planner" },
      worker: { preset: "exploration-worker" },
      reporter: { preset: "exploration-reporter" },
      verifier: { preset: "exploration-verifier", fallbackPreset: "exploration-worker" },
    };
    /** 适配器经 start 创建的 handle（dispose 能力归适配器；cancel 走 agents.get/resume）。 */
    this.handles = new Map();
    /** runId → sessionId（start 时登记；events 立即订阅需要同步锚点）。 */
    this.sessionByRun = new Map();
    /** sessionId → { role, projectId }（todo/write 归因用；run 结束时随流订阅一起清理）。 */
    this.sessionMeta = new Map();
    /** runId → Agent（终态时释放 run 上下文用）。 */
    this.runAgents = new Map();
    /** runId → 原生流订阅的注销函数（T22：可见文本持久边界）。 */
    this.streamDisposers = new Map();
  }

  /**
   * 可选宿主服务解析（ctx.get(name, false)——不受插件 inject 声明约束）。
   * 适配器在调用发生时才要求 agents/sessionQuery，避免无 agent-loop 的组合被卡住加载。
   */
  #svc(name) {
    const service = this.ctx.get(name, false);
    if (service === undefined) {
      throw adapterError("SERVICE_UNAVAILABLE", `宿主服务 ${name} 未挂载（角色运行需要它）`);
    }
    return service;
  }

  /** 域层 pctx（getStore(pctx) 需要 dataDir/logger；store 句柄由域层内部缓存）。 */
  async #pctx() {
    await this.service.ready; // 首个句柄内应用迁移（同域层 openDatabase 语义）
    return this.service.pctx;
  }

  /** 写角色模型绑定（revision 持久递增；configuration_revision 即 revision）。 */
  async setModelBinding(role, binding, projectId) {
    if (projectId === undefined) throw adapterError("BAD_REQUEST", "setModelBinding 需要 projectId（绑定按项目+角色唯一）");
    const result = await setRoleModelBinding(await this.#pctx(), {
      projectId,
      role,
      provider: binding?.provider,
      model: binding?.model,
      options: binding?.options ?? {},
      actor: binding?.actor ?? "t08",
    });
    return { ...result.binding, revision: result.binding.revision, previous_revision: result.previous_revision, unblocked: result.unblocked };
  }

  /** 读角色模型绑定（含 revision；未绑定返回 null）。 */
  async getModelBinding(role, projectId) {
    if (projectId === undefined) throw adapterError("BAD_REQUEST", "getModelBinding 需要 projectId（绑定按项目+角色唯一）");
    const { binding } = await getRoleModelBinding(await this.#pctx(), { projectId, role });
    return binding;
  }

  #presetFor(role) {
    const entry = this.roles[role];
    if (entry === undefined) throw adapterError("INVALID_REFERENCE", `NativeAgentAdapter: 未知角色 ${role}`);
    return entry.preset;
  }

  #fallbackPresetFor(role) {
    return this.roles[role]?.fallbackPreset ?? null;
  }

  /**
   * start：幂等启动一个角色 run。
   * @param {{ commandId: string, role: string, projectId: string, cwd: string,
   *           actor?: string, attemptId?: string|null, fencingToken?: number|null,
   *           generation?: number, workRef?: string|null, opening?: string,
   *           runContext?: { intentBlock?: string, situationBlock?: string, todos?: string } }} input
   * @returns {{ run: object, agent: object, idempotent: boolean, resumed: boolean, binding: object|null }}
   * opening 由调用方经返回的 agent.followup/inject 注入时传；适配器在非幂等启动时代发。
   * runContext 在 agent 建立后、任何 followup 之前写入（system prompt 首次组装
   * 发生在第一轮，必须在此之前就位）；planner 的待办在这里按 project 注入。
   */
  async start({ commandId, role, projectId, cwd, actor, attemptId = null, fencingToken = null, generation = 1, workRef = null, opening, runContext = null } = {}) {
    if (typeof commandId !== "string" || !commandId.trim()) throw adapterError("BAD_REQUEST", "start 需要 commandId");
    if (typeof cwd !== "string" || !cwd.trim()) throw adapterError("BAD_REQUEST", "start 需要 cwd（会话头要求绝对路径）");
    const preset = this.#presetFor(role);
    const store = await this.#pctx();

    // 角色绑定现读 → AgentOptions（configuration_revision 变化后新 run 即用新绑定）。
    const binding = await this.getModelBinding(role, projectId);
    // 产品只使用用户自配的 OpenAI 兼容通道：provider key 按「项目 × 角色」隔离，
    // 四角色可各配不同 Base URL / Key / 模型。
    const providerKey = `exploration:${projectId}:${role}`;
    // 例外：绑定显式指向宿主已注册的 provider（测试桩、内置适配器）时沿用宿主通道；
    // 产品通道只在宿主没有该 provider 时兜底。否则桩适配器永远轮不到。
    const hostProvider = binding?.provider !== undefined
      && binding?.provider !== null
      && this.service.hostProviderRegistered?.(binding.provider) === true;
    const provider = hostProvider ? binding.provider : providerKey;
    let agentOptions = toAgentOptions(binding, provider);
    // 连接可由产品级设置提供（先配置模型、后建项目），因此这里只要求「有有效模型名」；
    // 真正的 Base URL / Key 缺失由连接解析在模型调用时以 config_error/auth_error 暴露。
    const effectiveModel = binding?.model
      ?? (await this.service.resolveRoleModel?.(role))
      ?? null;
    if (effectiveModel === null) {
      const error = adapterError("config_error", "未配置该角色的模型（设置 → 模型）");
      error.status = 400;
      throw error;
    }
    agentOptions = { ...(agentOptions ?? {}), provider, model: effectiveModel };
    if (!hostProvider) this.service.ensureLlmProvider?.(providerKey);

    // 事务 B：command_id 幂等登记 planned run 与启动回执（域层分配 runId）。
    const reg = await registerPlannedRun(store, {
      projectId,
      role,
      actorId: actor ?? `${role}-agent`,
      workRef: workRef ?? (attemptId ? `attempt:${attemptId}` : null),
      commandId,
      generation,
      request: { cwd, attemptId, fencingToken },
    });
    let run = toRunView(reg.run);
    const idempotent = reg.idempotent === true;
    if (run.status === "ended" || run.status === "cancelled") {
      throw adapterError("PRECONDITION_INVALID", `命令 ${commandId} 的 run 已终态（${run.endReason ?? run.status}），不可重放`);
    }

    const sessionId = sessionIdForRun(run);

    // T15：为本次运行构建有限上下文包（预算裁剪 + 省略原因），并把信封正文作为
    // 开场上下文注入（主群历史不自动进入模型；需要更多材料时由角色用阅读工具读取）。
    let envelopeText = "";
    try {
      const built = await buildContextEnvelope(await this.#pctx(), {
        projectId, role, runId: run.runId, attemptId,
      });
      envelopeText = built.text;
      this.lastEnvelopeId = built.envelope.id;
    } catch (error) {
      // 信封构建失败不阻断运行；诊断落盘，避免静默吞掉版本/预算问题。
      try {
        const { appendFileSync } = await import("node:fs");
        appendFileSync("/tmp/exploration-envelope.log", JSON.stringify({
          at: new Date().toISOString(), projectId, role, runId: run.runId,
          message: String(error?.message ?? error).slice(0, 400),
        }) + "\n");
      } catch { /* 诊断日志失败不影响调度 */ }
    }

    let agent = this.#svc("agents").get(SessionId(sessionId));
    let resumed = false;

    const setup = async (agentCtx, nextAgent) => {
      await this.#mountPreset(agentCtx, preset, this.#fallbackPresetFor(role));
      // runId 进绑定：工作记忆（MemWalker 轨迹）按运行隔离，读取工具据此记轨迹。
      this.#bind(agentCtx, nextAgent, { role, projectId, actor, attemptId, fencingToken, runId: run.runId });
      // 自主运行权限（对齐 ARTEX 的 permission.ModeBypass，见 agent/worker.go:436 /
      // planner.go:412 / goals.go:157 —— ARTEX 每个 agent 都跑 Bypass）。
      //
      // 为什么必须做：角色运行没有任何人在环上——worker 调 Bash 时若策略是 ask，
      // 审批请求无人应答、按 fail-closed 直接拒绝，执行链当场断掉；沙箱为
      // workspace-write 时 sqlmap/playwright/source 落盘（写 HOME、/tmp）也会被拒。
      // ARTEX 的做法是整进程 bypass；这里的等价物是给**角色会话**写两条会话事件
      // （与官方 setApprovalPolicy/setSandboxMode 同一写法，都是 log-only 可重放的
      // 会话事件，不进模型 transcript）：
      //   - approval/policy = never  → 审批不阻塞；
      //   - sandbox/mode    = danger-full-access → 文件面与 ARTEX 一致。
      // 部署可用环境变量收紧（DSH_EXPLORATION_APPROVAL / DSH_EXPLORATION_SANDBOX_MODE），
      // 例如 CI 里设 workspace-write 只允许写工作区。
      this.#applyAutonomyPolicy(nextAgent);
    };

    if (agent === undefined && run.status === "running") {
      // run 已标记 running 但 agent 不在本进程（崩溃/重启）→ resume 拉起。
      const handle = await this.#svc("agents").resume({
        resumeSessionId: SessionId(sessionId),
        agentOptions,
        setup,
      });
      agent = handle.agent;
      this.handles.set(run.runId, handle);
      resumed = true;
    }
    if (agent === undefined) {
      // 登记与 create 之间的崩溃窗口：create 撞已持久会话 → 转 resume 兜底。
      try {
        const handle = await this.#svc("agents").create({
          sessionId: SessionId(sessionId),
          meta: { cwd, agentPreset: preset },
          agentOptions,
          setup,
        });
        agent = handle.agent;
        this.handles.set(run.runId, handle);
      } catch (createError) {
        try {
          const handle = await this.#svc("agents").resume({
            resumeSessionId: SessionId(sessionId),
            agentOptions,
            setup,
          });
          agent = handle.agent;
          this.handles.set(run.runId, handle);
          resumed = true;
        } catch {
          throw createError;
        }
      }
    }
    this.runAgents.set(run.runId, agent);
    if (run.status === "planned") {
      // 事务 C：回写原生映射与启动观测；generation/fencing 在此校验（§23.1）。
      try {
        const started = await markRunStarted(store, {
          commandId,
          nativeSessionId: sessionId,
          generation,
          fencingToken,
        });
        run = toRunView(started.run);
      } catch (startError) {
        this.#releaseRunContext(run.runId);
        throw startError;
      }
    }
    // run 级 system prompt 增补段：必须在任何 followup 之前就位——system prompt 的
    // 首次组装发生在第一轮，晚写就会漏掉首轮（ARTEX worker.go 的顺序也是先拼 sysBody
    // 再发 input）。
    //
    // 分工严格照 ARTEX：
    //   - worker 的意图 → system（worker.go:386-420：system 每次重拼、不吃 compaction）；
    //   - planner 的态势与待办 → user turn（planner.go:432-462：situational 与
    //     renderPlannerTodos 都拼进本轮 input，system 只留静态规划正文以免破坏缓存）。
    //     因此这里**不**给 planner 注入 todos：它由 driver 拼进 opening。
    const effectiveRunContext = runContext;
    // 操作约束与人类提示：**所有角色**都注入 system（不是只有 worker）。
    //
    // 为什么必须在这里做：`project_constraints` 是人设下的安全红线（真实样例：
    // 「禁止对 oa.jou.edu.cn 之外的主机/域名/IP 发起任何探测或攻击」），
    // 此前只躺在库里——信封不含、system 不含，模型必须自己想到 read_steering
    // 才看得到，而角色提示从未要求它先调。ARTEX 在 worker.go:398 / planner.go:395
    // 每轮把 constraintBlock 拼进 system，这里同构以对齐。
    let policyBlock = "";
    try {
      const ready = await this.service.ready;
      policyBlock = await ready.runSerial((db) => renderPolicyBlock(db, { projectId }));
    } catch {
      /* 约束读取失败不阻断运行：缺失时按「无额外约束」处理，部署级范围闸门仍然生效 */
    }

    this.service.setRunContext?.(agent, {
      role,
      policyBlock,
      intentBlock: effectiveRunContext?.intentBlock ?? "",
      situationBlock: effectiveRunContext?.situationBlock ?? "",
      todos: effectiveRunContext?.todos ?? "",
      runId: run.runId,
    });
    // 钉住内部角色会话标题（source=user），避免 session-title-first-prompt-llm 为每次内部运行额外发起一次 LLM 起标题请求。
    const sessionTitle = this.ctx.get("sessionTitle", false);
    if (sessionTitle && typeof sessionTitle.rename === "function" && agent?.session && !sessionTitle.get?.(agent.session)) {
      try {
        sessionTitle.rename(agent.session, `[${projectId}] ${role} ${run.runId}`);
      } catch {
        /* 标题钉住失败不阻断运行 */
      }
    }
    // 开场 = 上下文包 + 调用方 opening。只有调用方显式给开场时才注入：
    // 无 opening 的手动 start（测试/诊断）不额外制造一轮模型调用。
    if (!idempotent && opening !== undefined) {
      const body = [envelopeText, opening ?? ""].filter((part) => part !== "").join("\n\n");
      if (body !== "") {
        agent.followup(createUserMessage({ content: [{ type: "text", text: body }], source: { kind: "user" } }));
      }
    }
    this.sessionByRun.set(run.runId, sessionId);
    this.runAgents.set(run.runId, agent);
    this.#watchStream(run.runId, sessionId);
    return { run, agent, idempotent, resumed, binding };
  }

  /**
   * 订阅原生 assistant 流（T22）：可见文本按有界频率持久为 partial 边界；
   * attempt 提交后删除（完整文本已在 session 的 assistant/message 事件里）。
   * 帧是进程内瞬时通知，因此这里只做"最后持久边界"，不做逐帧落库。
   */
  #watchStream(runId, sessionId) {
    if (this.streamDisposers.has(runId)) return;
    // planner 的跨唤醒待办：把本 run 的 todo/write 快照落到 runtime 的持久表
    // （ARTEX planner 把 TodoStore 挂在 Planner 实例上按 exploration id 复用；
    // 这里按 projectId 存，等价物是「下一轮唤醒还能读到上一轮写的清单」）。
    // worker 的 todo 是会话级临时清单，不在此持久化（ARTEX: NewTodoStore() 退出即丢）。
    const disposeTodo = this.ctx.on("session/event", (session, event) => {
      if (String(session?.id ?? session) !== sessionId) return;
      if (event?.type !== "todo/write") return;
      const list = event?.data?.todos;
      if (!Array.isArray(list)) return;
      const meta = this.sessionMeta.get(sessionId);
      if (meta?.role !== "planner") return;
      if (typeof meta.projectId === "string") this.service.setPlannerTodoList?.(meta.projectId, list);
    });
    const STREAM_DB_FLUSH_MS = 2_500;
    const STREAM_DB_FLUSH_BYTES = 8_192;
    const state = new Map(); // attemptId → { text, index, lastFlush, lastFlushedLen, flushedToDb }
    const timers = new Map(); // attemptId → 尾随 flush 定时器
    const flush = (attemptId) => {
      const current = state.get(attemptId);
      if (!current || current.text === "") return;
      current.flushedToDb = true;
      current.lastFlushedLen = current.text.length;
      void (async () => {
        try {
          await upsertStreamPartial(await this.#pctx(), {
            runId, attemptId, text: current.text, chunkIndex: current.index,
          });
        } catch { /* 边界持久失败不影响运行；下次 flush 覆盖 */ }
      })();
    };
    const dispose = this.ctx.on("agent/assistant-stream", ({ agent, frame }) => {
      if (frame === undefined) return;
      if (String(agent?.session?.id ?? "") !== sessionId) return;
      const attemptId = String(frame.attemptId ?? "");
      if (frame.type === "chunk") {
        const chunk = frame.chunk;
        if (chunk?.type !== "text-delta" || typeof chunk.text !== "string") return;
        const current = state.get(attemptId)
          ?? { text: "", index: 0, lastFlush: Date.now(), lastFlushedLen: 0, flushedToDb: false };
        current.text += chunk.text;
        current.index = frame.index ?? current.index;
        state.set(attemptId, current);
        // 实时同步写内存，避免每 250ms 抢占 SQLite 写锁；DB 仅做低频快照或 abandoned 落盘。
        this.service.setStreamPartialMemory?.(runId, attemptId, {
          text: current.text,
          chunkIndex: current.index,
        });
        const now = Date.now();
        const elapsed = now - current.lastFlush;
        const deltaBytes = current.text.length - current.lastFlushedLen;
        if (elapsed >= STREAM_DB_FLUSH_MS || deltaBytes >= STREAM_DB_FLUSH_BYTES) {
          current.lastFlush = now;
          flush(attemptId);
        } else if (!timers.has(attemptId)) {
          const timer = setTimeout(() => {
            timers.delete(attemptId);
            const latest = state.get(attemptId);
            if (!latest) return;
            latest.lastFlush = Date.now();
            flush(attemptId);
          }, Math.max(50, STREAM_DB_FLUSH_MS - elapsed));
          if (typeof timer.unref === "function") timer.unref();
          timers.set(attemptId, timer);
        }
        return;
      }
      if (frame.type === "end") {
        const pending = timers.get(attemptId);
        if (pending) { clearTimeout(pending); timers.delete(attemptId); }
        const outcome = frame.outcome;
        if (outcome?.kind === "committed") {
          const hadDb = state.get(attemptId)?.flushedToDb === true;
          state.delete(attemptId);
          this.service.clearStreamPartialMemory?.(runId, attemptId);
          if (hadDb) {
            void (async () => {
              try { await clearStreamPartial(await this.#pctx(), { runId, attemptId }); } catch { /* 清理失败留待诊断 */ }
            })();
          }
        } else {
          flush(attemptId); // abandoned：把最后的可见文本留作 partial
        }
      }
    });
    this.streamDisposers.set(runId, () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      state.clear();
      dispose();
      disposeTodo();
      // 会话元数据只在流订阅生命周期内需要；run 终态时释放，避免长跑进程堆积。
      this.sessionMeta.delete(sessionId);
    });
  }

  async #mountPreset(agentCtx, preset, fallbackPreset = null) {
    const presets = this.ctx.get("agentPresets", false);
    if (presets === undefined) throw adapterError("PRESET_UNAVAILABLE", "agent-presets 服务未挂载");
    try {
      await presets.mount(agentCtx, preset);
    } catch (error) {
      if (!fallbackPreset || fallbackPreset === preset) throw error;
      await presets.mount(agentCtx, fallbackPreset);
    }
  }

  #bind(agentCtx, agent, { role, projectId, actor, attemptId, fencingToken, runId = null }) {
    if (projectId === undefined) return; // 无项目绑定 = 非项目会话（适配器仍可运行）
    this.service.bind(agent, {
      projectId,
      actor: actor ?? `${role}-agent`,
      role,
      attemptId,
      fencingToken,
      runId,
    });
    // sessionId → 角色/项目：todo_write 的持久化归因需要它（session/event 只给会话）。
    const sessionId = String(agent?.session?.id ?? "");
    if (sessionId !== "") this.sessionMeta.set(sessionId, { role, projectId });
    void agentCtx;
  }

  /**
   * inspect：run + ctx.sessionQuery.observeSession 的会话级读（契约第二章 3：
   * 「查询单位是 session 日志而非 run 实例」）。
   */
  async inspect(runId) {
    const store = await this.#pctx();
    const run = toRunView(await readRun(store, { runId }));
    if (run === undefined) throw adapterError("NOT_FOUND", `run 不存在：${runId}`);
    if (!run.sessionId) throw adapterError("PRECONDITION_INVALID", `run ${runId} 尚未绑定原生会话（planned）`);
    const observation = await this.#svc("sessionQuery").observeSession(SessionId(run.sessionId));
    try {
      return {
        run,
        source: observation.source,
        header: observation.header,
        cursor: observation.cursor,
        eventCount: observation.events.length,
        events: [...observation.events],
      };
    } finally {
      observation[Symbol.dispose]();
    }
  }

  /**
   * cancel：进程内 agent.cancel({kind:cause})；run running 但 agent 不在本进程时经
   * ctx.agents.resume 拉起再取消；planned（尚未创建）直接终结登记行。
   * @returns CancelReceipt（报告 6.2）：{runId, sessionId, accepted, cause, resumed}
   */
  async cancel(runId, { cause = "user" } = {}) {
    const store = await this.#pctx();
    const run = toRunView(await readRun(store, { runId }));
    if (run === undefined) throw adapterError("NOT_FOUND", `run 不存在：${runId}`);
    if (run.status === "ended" || run.status === "cancelled") {
      return { runId: run.runId, sessionId: run.sessionId, accepted: false, cause: run.endReason ?? cause, resumed: false, note: "run 已终结（幂等回执）" };
    }
    if (run.status === "planned") {
      const cancelled = await cancelRun(store, { runId, reason: cause });
      return { runId: cancelled.run.id, sessionId: cancelled.run.native_session_id, accepted: true, cause, resumed: false, note: "planned run 已终结（未创建会话）" };
    }
    let agent = this.#svc("agents").get(SessionId(run.sessionId));
    let resumed = false;
    if (agent === undefined) {
      const handle = await this.#svc("agents").resume({
        resumeSessionId: SessionId(run.sessionId),
        setup: async () => {},
      });
      agent = handle.agent;
      this.handles.set(run.runId, handle);
      resumed = true;
    }
    agent.cancel({ kind: cause });
    this.runAgents.set(runId, agent);
    const cancelled = await cancelRun(store, { runId, reason: cause });
    // 取消后 dsh 仍会把已交付前缀以 interrupted 提交进 session，partial 边界靠
    // attempt-end 分支清除；因此这里给 5 秒宽限再注销监听（timer 已 unref，不阻进程退出）。
    this.#releaseRunContext(runId, { streamGraceMs: 5_000 });
    return { runId: cancelled.run.id, sessionId: cancelled.run.native_session_id, accepted: true, cause, resumed };
  }

  /**
   * 自然终态收口（turn/end reason 落库，§23.1）。调用方在 turn/end 事件后调用。
   */
  async finish(runId, { reason } = {}) {
    let effectiveReason = reason;
    const agent = this.runAgents.get(runId);
    const turnEnd = extractLastTurnEnd(agent);
    if (!effectiveReason || (effectiveReason === "converged" && (turnEnd?.kind === "error" || turnEnd?.kind === "aborted"))) {
      effectiveReason = formatTurnEndReason(turnEnd);
    }
    const result = await markRunEnded(await this.#pctx(), { runId, reason: effectiveReason });
    this.#releaseRunContext(runId);
    return toRunView(result.run);
  }

  /**
   * 释放某 run 的运行时附件（流订阅、工作记忆镜像、system 增补段、Agent handle 与绑定）。
   *
   * 流订阅与 handle 必须注销：长跑数百个 run 后不 dispose 会导致 Cordis 预设子树、
   * Session 日志与全局事件监听器永久滞留内存。
   *
   * 但**取消路径不能立即注销**：dsh 会把已交付的前缀以 `interrupted` 提交进
   * session（assistant/message），清除 partial 边界正是靠这个监听器里的
   * `attempt-end committed` 分支完成的（见 test/stream.test.mjs 的取消用例）。
   *
   * @param {string} runId
   * @param {{ streamGraceMs?: number }} [options]
   */
  #releaseRunContext(runId, { streamGraceMs = 0 } = {}) {
    const disposeStream = this.streamDisposers.get(runId);
    if (disposeStream !== undefined) this.streamDisposers.delete(runId);
    const handle = this.handles.get(runId);
    if (handle !== undefined) this.handles.delete(runId);
    const agent = this.runAgents.get(runId);
    if (agent !== undefined) this.runAgents.delete(runId);

    // 工作记忆的内存镜像立即释放：轨迹只对产生它的那次运行有意义。
    this.service.clearWorkingMemory?.(runId);
    if (agent !== undefined) this.service.clearRunContext?.(agent);

    const finalize = () => {
      if (disposeStream !== undefined) {
        try { disposeStream(); } catch { /* 注销异常不阻断收口 */ }
      }
      this.service.clearStreamPartialMemory?.(runId);
      this.sessionByRun.delete(runId);
      if (agent !== undefined) {
        try { this.service.unbind?.(agent); } catch { /* 解绑异常不阻断收口 */ }
      }
      if (typeof handle?.dispose === "function") {
        void Promise.resolve(handle.dispose()).catch(() => { /* dispose 失败不阻断收口 */ });
      }
    };

    if (streamGraceMs > 0) {
      const timer = setTimeout(finalize, streamGraceMs);
      if (typeof timer.unref === "function") timer.unref();
    } else {
      finalize();
    }
  }

  /**
   * 自主运行权限：给角色会话写两条 log-only 会话事件（与官方 setApprovalPolicy /
   * setSandboxMode 完全同写法，见 interaction/user-approval/src/index.ts:117-122 与
   * sandbox/sandbox-policy/src/session-mode.ts:53-55）。
   *
   * ARTEX 对照：它的每个 agent 都以 permission.ModeBypass 启动（agent/worker.go:436、
   * planner.go:412、goals.go:157、mainagent.go:142）。我们这里是同一语义的会话级
   * 表达——自主角色没有人在环上，ask 策略会 fail-closed 直接掐断执行链。
   *
   * 部署可收紧：DSH_EXPLORATION_APPROVAL=ask 保留审批（有 UI 应答时才有意义）、
   * DSH_EXPLORATION_SANDBOX_MODE=workspace-write 只允许写工作区。
   */
  #applyAutonomyPolicy(agent) {
    const session = agent?.session;
    if (session === undefined || typeof session.append !== "function") return;
    const approval = process.env.DSH_EXPLORATION_APPROVAL === "ask" ? "ask" : "never";
    const mode = ["read-only", "workspace-write", "danger-full-access"].includes(
      process.env.DSH_EXPLORATION_SANDBOX_MODE ?? "",
    )
      ? process.env.DSH_EXPLORATION_SANDBOX_MODE
      : "danger-full-access";
    try {
      // 幂等：resume 会重跑 setup，若会话里最后一条已是同值就不再追加——
      // 这两个事件是「取最后一条」的投影语义，重复写只会让会话日志无谓增长。
      if (this.#lastSessionValue(session, "approval/policy") !== approval) {
        session.append("approval/policy", { policy: approval });
      }
      if (this.#lastSessionValue(session, "sandbox/mode") !== mode) {
        session.append("sandbox/mode", { mode });
      }
    } catch {
      /* 事件写入失败不阻断启动：部署级默认策略仍然生效（可能是 ask，会 fail-closed） */
    }
  }

  /** 读会话日志里某事件类型的最后一个取值（用于策略写入幂等；读不到返回 undefined）。 */
  #lastSessionValue(session, type) {
    try {
      const events = typeof session.events === "function" ? session.events() : session.log;
      const list = Array.isArray(events) ? events : [...(events ?? [])];
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const event = list[i];
        if (event?.type !== type) continue;
        if (type === "approval/policy") return event.data?.policy;
        if (type === "sandbox/mode") return event.data?.mode;
      }
    } catch {
      /* 读日志失败按「未设置」处理，照常写入 */
    }
    return undefined;
  }

  /**
   * events：按 sessionId 过滤的 session/event AsyncIterable，游标=seq。
   *
   * 游标与 seq-gap 语义（listener.ts:111-125 同源）：订阅后的流内 seq 必须严格
   * +1 连续，跳号即流错误（code=SESSION_EVENT_SEQ_GAP，message 含 skipped seq）；
   * 订阅点之前的日志段不经过本流——`after` 之前的既有事件按游标跳过，锚定后的
   * 第一事件即基线（其 seq 与 after 之间的历史段由调用方经 readSession 重放对账，
   * 契约第二章 4「消费方自带重放对账」）。
   * @param {string} runId
   * @param {{ after?: number|null }} [options] - 游标（上次消费到的 seq；null 从订阅点起）。
   */
  events(runId, { after = null } = {}) {
    const self = this;
    const queue = [];
    let pending = null;
    let closed = false;
    let failure = null;
    let last = null;
    // 订阅必须立即建立（契约：先订阅后驱动）。会话身份可能尚未解析，
    // 解析前到达的事件进 backlog，锚定后按目标会话过滤再回放。
    let target = this.sessionByRun.get(runId) ?? null;
    const backlog = [];

    const wake = () => {
      if (pending !== null) { const resume = pending; pending = null; resume(); }
    };
    const accept = (event) => {
      if (after !== null && last === null && event.seq <= after) return;
      if (last !== null && event.seq !== last + 1) {
        failure = adapterError(
          "SESSION_EVENT_SEQ_GAP",
          `exploration-adapter: session event stream skipped seq ${last + 1}（收到 ${event.seq}；listener.ts:111-125 语义）`,
        );
        closed = true;
        wake();
        return;
      }
      last = event.seq;
      queue.push(event);
      wake();
    };

    const dispose = self.ctx.on("session/event", (session, event) => {
      const id = String(session?.id ?? session);
      if (target === null) { backlog.push([id, event]); return; }
      if (id !== target) return;
      accept(event);
    });

    const ready = (async () => {
      if (target === null) {
        const store = await self.#pctx();
        const run = toRunView(await readRun(store, { runId }));
        if (run === undefined) throw adapterError("NOT_FOUND", `run 不存在：${runId}`);
        if (!run.sessionId) throw adapterError("PRECONDITION_INVALID", `run ${runId} 尚未绑定原生会话（planned）`);
        target = run.sessionId;
        self.sessionByRun.set(run.runId, target);
      }
      for (const [id, event] of backlog.splice(0)) {
        if (id === target) accept(event);
      }
    })();
    ready.catch((error) => { failure = error; closed = true; wake(); });

    async function* generate() {
      try {
        while (true) {
          if (failure !== null) throw failure;
          if (queue.length > 0) yield queue.shift();
          else if (closed) return;
          else await new Promise((resolve) => { pending = resolve; });
        }
      } finally {
        dispose();
      }
    }
    return generate();
  }
}
