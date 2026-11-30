/**
 * exploration-runtime 服务面（T09 主段；契约 port/docs/native-integration-contract.md 第二章 5/8、第八章）。
 *
 * 职责：
 *   1. 以注入的数据目录打开 exploration-domain 的受控存储（getStore → openDatabase，
 *      迁移 0001–0014 在首个句柄内应用）并作为 ctx 服务暴露（ctx.provide('exploration', …)）；
 *   2. 维护「dsh Agent → 业务项目会话」绑定（bind/unbind/bindingOf/setAttempt）：
 *      绑定经 exploration-domain 的 issueSession 签发（sessions.mjs：进程内签发通道，
 *      project_id/actor/role 以签发为准，§11.1），绑定携带 Attempt 执行权（attemptId +
 *      fencingToken）时进入 attempt 模式，否则为 project 模式（无 Attempt 的项目角色）；
 *   3. 作为业务网关与业务工具的统一入口：gateway.preExecute / gateway.settleOnResult
 *      （lib/gateway.mjs）与 registerBusinessTools（lib/business-tools.mjs）都经本服务
 *      取绑定与领域操作。
 *
 * 边界（与 T05 移植裁决一致）：数据目录一律构造参数注入（宿主接 ctx.dshHomePath），
 * 缺参显式抛错，不做环境变量/家目录兜底；本模块不做角色预设与挂载（下一段）。
 */
import { join } from "node:path";

import {
  toolGateway,
  reportProgress,
  dispatchAttempt,
  sweepExecutionState,
  reconcileProjectOrphans,
} from "@deepseek-ai/exploration-domain/lib/store/attempts.mjs";
import { evaluateTarget } from "@deepseek-ai/exploration-domain/lib/store/scope.mjs";
import {
  getStore,
  closeStore,
  createProject,
  getProjectScope,
  deleteProject,
  updateProjectLifecycle,
  archiveProject,
  unarchiveProject,
  purgeProjectFiles,
  renameProject,
  createScopeRevision,
  mergeAssets,
  updateAsset,
} from "@deepseek-ai/exploration-domain/lib/store/record-service.mjs";
import { ROLE_PROMPTS } from "./roles/prompts.mjs";
import {
  getCurrentRolePrompt, seedRolePrompt, setRolePrompt,
} from "@deepseek-ai/exploration-domain/lib/store/role-prompts.mjs";
import {
  createRequirementVersion,
  listRequirementVersions,
} from "@deepseek-ai/exploration-domain/lib/store/requirements.mjs";
import { issueSession, revokeSession, ROLES } from "@deepseek-ai/exploration-domain/lib/store/sessions.mjs";
import { getRecord } from "@deepseek-ai/exploration-domain/lib/store/records-read.mjs";

import { NETWORK_TOOLS } from "./gateway.mjs";
import { ROLE_TOOLS, WIRED_ENTRIES } from "./role-catalog.mjs";

/** 静音日志（测试/无 logger 宿主的兜底；不吞错误——错误仍向调用方抛出）。 */
const QUIET_LOGGER = { info: () => {}, warn: () => {}, error: () => {} };

/**
 * 创建 exploration 运行时服务。
 * @param {{ logger?: object, dataDir: string, pluginDir?: string, version?: string }} input
 */
export function createRuntime({ logger, dataDir, pluginDir = "", version = "" }) {
  if (!dataDir || typeof dataDir !== "string") {
    throw new Error("exploration-runtime: createRuntime 需要显式注入 dataDir（数据目录一律构造参数注入，不做环境变量/家目录兜底）");
  }
  const pctx = { logger: logger || QUIET_LOGGER, dataDir, pluginDir, version };

  /** dsh Agent（对象身份）→ 绑定；WeakMap 随 Agent 回收，无需显式清理。 */
  const bindings = new WeakMap();
  /** 在途网关调用：ToolExecution（对象身份）→ { binding, toolCallId, targets }。 */
  const pendingCalls = new WeakMap();
  /** 已挂载角色观测面（角色插件 apply 记录；组合启动测试断言用）。 */
  const roleMounts = new Map();
  /**
   * run 级上下文（run → 该 run 的意图/交付要求/态势正文）。
   *
   * 为什么按 Agent 对象而不是按 session：systemPrompt.section 的 text 函数每次
   * 组装拿到的是 AssembleContext.agent，正是工具管线里绑定的同一对象身份
   * （core/system-prompt/src/index.ts:41-48 的 AssembleContext 含 agent）。用
   * Agent 对象做键，渲染时不需要再解析会话头。
   *
   * ARTEX 对照（agent/worker.go:386-420）：worker 把「意图 + 意图锚定资产原始数据
   * + 启动指令」拼进 system prompt，理由是 system 每次 run 重拼、绝不被 compaction
   * 压掉，长 run 里意图永远在场；planner 相反，态势块放 user turn（可降级、容忍
   * stale）。这里照抄这个分叉：worker 的意图进 system，planner 的态势进 user。
   */
  const runContexts = new WeakMap();
  /**
   * planner 跨唤醒持久待办（projectId → 待办条目数组）。
   *
   * ARTEX 对照（agent/planner.go:43-52,106-145）：每次唤醒是全新会话，但 TodoStore
   * 由 Planner 实例按 exploration id 保留，于是串行利用链能「记一次、多轮按依赖逐步
   * 派发」而不是一次性前置展开。我们按 projectId 持有同一份清单。
   */
  const plannerTodos = new Map();
  /**
   * 工作记忆（runId → 轨迹条目数组）。
   *
   * 机制出处：MemWalker（arXiv:2310.05029 §3.3）——「树是静态的、工作记忆是动态的」，
   * 导航过程中把访问过的节点摘要累积起来、注入后续 prompt（论文实测消融掉掉 5–13%
   * 准确率，因为回溯后要靠它保持方向感）。
   *
   * 为什么放内存而不是每次读库：system prompt 的 section text 是**同步**函数
   * （core/system-prompt/src/index.ts:66），每轮组装都会调用一次；异步读库做不到。
   * 库里的 working_memory 表是持久审计面，这里是同一批条目的内存镜像——两者由
   * appendWorkingMemory 同时写，顺序一致。
   */
  const workingMemoryByRun = new Map();
  /** 工作记忆累计写入条数（单调递增，不受 24 条环形上限截断，供长跑分桶刷新）。 */
  const workingMemoryTotalByRun = new Map();
  /** 每次运行注入的工作记忆上限（条），最近优先保留。 */
  const WORKING_MEMORY_MAX_ENTRIES = 24;
  /** 进程内协程事件唤醒枢纽：`${projectId}:${role}` -> Set<() => void>。 */
  const wakeWaiters = new Map();
  /** 项目级前端 SSE 推送监听器：projectId -> Set<(event) => void>。 */
  const projectPulseListeners = new Map();
  /** 流式可见文本内存缓存：runId -> Map<attemptId, { attempt_id, text, chunk_index, updated_at }>。 */
  const streamPartialsMemory = new Map();

  const service = {
    kind: "exploration-runtime",
    pctx,
    dataDir,

    /** 角色目录（role-catalog.mjs）：角色 → 工具名 + 已接线条目（业务工具注册输入）。 */
    catalog: { roles: ROLE_TOOLS, wiredEntries: WIRED_ENTRIES },

    /**
     * 角色系统提示词（ARTEX agent_prompts 同构）：
     *   默认正文播种进 role_prompts（version 1），UI 编辑=新版本，当前=最大版本；
     *   本缓存随 PUT/重置即时刷新，systemPrompt.section 以函数文本每次组装取值——
     *   修改无需重启。缓存未加载或无版本时回退内置默认。
     */
    _rolePromptCache: new Map(),
    resolveRolePrompt(role) {
      const cached = service._rolePromptCache.get(role);
      return typeof cached === "string" && cached.trim() !== "" ? cached : null;
    },
    async ensureRolePromptsSeeded() {
      for (const [role, content] of Object.entries(ROLE_PROMPTS)) {
        await seedRolePrompt(pctx, { role, content, actor: "system" });
      }
      await service.refreshRolePrompts();
    },
    async refreshRolePrompts() {
      for (const role of Object.keys(ROLE_PROMPTS)) {
        const current = await getCurrentRolePrompt(pctx, role);
        if (current) service._rolePromptCache.set(role, current.content);
        else service._rolePromptCache.delete(role);
      }
    },
    async updateRolePrompt({ role, content, note, actor }) {
      const saved = await setRolePrompt(pctx, { role, content, note, actor });
      await service.refreshRolePrompts();
      return saved;
    },
    async resetRolePrompt({ role, actor }) {
      const fallback = ROLE_PROMPTS[role];
      if (typeof fallback !== "string") {
        throw new Error(`exploration-runtime: 未知角色提示：${role}`);
      }
      const saved = await setRolePrompt(pctx, {
        role, content: fallback, note: "恢复内置默认", actor,
      });
      await service.refreshRolePrompts();
      return saved;
    },

    /**
     * 网络工具可见性（产品决策：用户要求完全放开联网查阅）。
     *
     * 历史实现会对项目角色 deny web_fetch/web_search。现在改为不收紧：角色可以
     * 自由查阅公开资料。网关侧同样放行（gateway.mjs allowNetworkTool），并记录
     * 「不受授权范围约束、结果不进证据链」的提示。
     *
     * 保留方法与调用点，便于将来需要时重新加回策略。
     * @param {{ tools: { register?, restrict(filter): () => void } }} _agentCtx
     * @returns {undefined} 不施加任何限制。
     */
    restrictNetworkTools(_agentCtx) {
      return undefined;
    },

    /** 打开（或复用）受控存储句柄；迁移在首个句柄内应用（lib/db.mjs openDatabase）。 */
    get ready() {
      return getStore(pctx);
    },

    /** 关闭并丢弃缓存句柄（插件卸载/进程退出）。 */
    async close() {
      await closeStore(pctx);
    },

    /**
     * 绑定 dsh Agent 到业务项目会话。
     * @param {object} agent - dsh Agent 实例（工具管线 exec.agent 的同一对象身份）。
     * @param {{ projectId: string, actor: string, role: string,
     *           attemptId?: string|null, fencingToken?: number|null }} input
     * @returns 绑定对象（只读视图；执行权变更经 setAttempt）。
     */
    bind(agent, { projectId, actor, role, attemptId = null, fencingToken = null, runId = null } = {}) {
      if (!agent || (typeof agent !== "object" && typeof agent !== "function")) {
        throw new Error("exploration-runtime: bind 需要 dsh Agent 对象");
      }
      if (typeof projectId !== "string" || !projectId.trim()) {
        throw new Error("exploration-runtime: bind 需要 projectId");
      }
      if (typeof actor !== "string" || !actor.trim()) {
        throw new Error("exploration-runtime: bind 需要 actor");
      }
      if (!ROLES.includes(role)) {
        throw new Error(`exploration-runtime: 未知角色 ${role}（允许：${ROLES.join(" / ")}；sessions.mjs §8.3）`);
      }
      if (attemptId != null && typeof attemptId !== "string") {
        throw new Error("exploration-runtime: attemptId 必须是字符串或 null");
      }
      if (fencingToken != null && (!Number.isInteger(fencingToken))) {
        throw new Error("exploration-runtime: fencingToken 必须是整数或 null（§10.2）");
      }
      // 会话由程序签发（sessions.mjs：仅进程内通道，不经端点）；project_id/actor/role
      // 以签发为准，模型与工具参数自报一律忽略（§11.1）。
      const session = issueSession({ project_id: projectId, actor, role });
      const binding = {
        session,
        /** attempt 模式（持有 Attempt 执行权，工具调用经网关登记）；project 模式只做范围闸门。 */
        mode: attemptId ? "attempt" : "project",
        attemptId: attemptId ?? null,
        fencingToken: fencingToken ?? null,
        /** 本次原生运行号：工作记忆（MemWalker 轨迹）按它隔离作用域。 */
        runId: runId ?? null,
      };
      bindings.set(agent, binding);
      return { ...binding, session: { ...session } };
    },

    /** 解除绑定（返回是否确有绑定）；签发的业务会话同步撤销（sessions.mjs revokeSession，幂等）。 */
    unbind(agent) {
      const binding = bindings.get(agent);
      if (binding === undefined) return false;
      bindings.delete(agent);
      revokeSession(binding.session.session_token);
      return true;
    },

    /** 读取绑定；未绑定返回 undefined（网关对未绑定调用不干预）。 */
    bindingOf(agent) {
      const binding = agent ? bindings.get(agent) : undefined;
      return binding === undefined ? undefined : { ...binding, session: { ...binding.session } };
    },

    /**
     * 更新执行权（领取/续租后 fencing token 单调递增，attempts.mjs §10.2）。
     * 仅对已有绑定生效；attemptId 为 null 视为脱离 attempt 模式。
     */
    setAttempt(agent, { attemptId, fencingToken } = {}) {
      const binding = agent ? bindings.get(agent) : undefined;
      if (binding === undefined) {
        throw new Error("exploration-runtime: setAttempt 需要已绑定 Agent");
      }
      if (attemptId != null && typeof attemptId !== "string") {
        throw new Error("exploration-runtime: attemptId 必须是字符串或 null");
      }
      if (fencingToken != null && !Number.isInteger(fencingToken)) {
        throw new Error("exploration-runtime: fencingToken 必须是整数或 null（§10.2）");
      }
      binding.attemptId = attemptId ?? null;
      binding.fencingToken = fencingToken ?? null;
      binding.mode = binding.attemptId ? "attempt" : "project";
      return { ...binding, session: { ...binding.session } };
    },

    /* ── 网关登记簿（lib/gateway.mjs 使用；对业务工具/测试暴露查询面） ── */

    /** 标记在途网关调用（pre-execute 登记 start 成功后调用）。 */
    markPending(exec, payload) {
      pendingCalls.set(exec, payload);
    },
    /** 查看在途调用（不消费；观测/测试用）。 */
    pendingOf(exec) {
      const pending = pendingCalls.get(exec);
      return pending === undefined ? undefined : { ...pending, binding: { ...pending.binding, session: { ...pending.binding.session } } };
    },
    /** 取出并清除在途调用（tools/result 落定；一次性）。 */
    takePending(exec) {
      const pending = pendingCalls.get(exec);
      pendingCalls.delete(exec);
      return pending;
    },

    /** 记录角色挂载（lib/roles/plugin.mjs apply 时调用）。 */
    noteRoleMount(role, detail) {
      roleMounts.set(role, { role, mountedAt: new Date().toISOString(), ...detail });
    },
    /** 已挂载角色观测（role → 挂载详情）。 */
    mountedRoles() {
      return Object.fromEntries(roleMounts);
    },

    /* ── run 级上下文（system prompt 动态段的取数与写入面） ── */

    /**
     * 写入某个 Agent 本次 run 的系统提示增补段。
     *
     * 调用方（driver）在任何 followup 之前设置；适配器把它视为「本次 run 的意图
     * 与执行边界」，由角色插件在每次组装时渲染进 system prompt 尾部。
     * @param {object} agent - dsh Agent（与 bind 相同的对象身份）。
     * @param {{ role: string, intentBlock?: string, situationBlock?: string,
     *           todos?: string, runId?: string|null }} input
     */
    setRunContext(agent, { role, policyBlock = "", intentBlock = "", situationBlock = "", todos = "", runId = null } = {}) {
      if (!agent || (typeof agent !== "object" && typeof agent !== "function")) {
        throw new Error("exploration-runtime: setRunContext 需要 dsh Agent 对象");
      }
      runContexts.set(agent, {
        role,
        // 操作约束 + 人类提示（安全红线；所有角色每轮都在 system 里）
        policyBlock: String(policyBlock ?? ""),
        intentBlock: String(intentBlock ?? ""),
        situationBlock: String(situationBlock ?? ""),
        todos: String(todos ?? ""),
        runId: runId ?? null,
        setAt: new Date().toISOString(),
      });
    },
    /** 读取某个 Agent 的 run 上下文；未设置返回 undefined。 */
    runContextOf(agent) {
      const context = agent ? runContexts.get(agent) : undefined;
      return context === undefined ? undefined : { ...context };
    },
    /** 清空 run 上下文（run 结束/取消时释放，避免下一轮误用旧意图）。 */
    clearRunContext(agent) {
      return agent ? runContexts.delete(agent) : false;
    },

    /**
     * 预加载/异步读取 planner 跨唤醒待办（从 SQLite planner_todos 恢复到内存缓存）。
     * @param {string} projectId
     * @returns {Promise<Array<{content: string, status: string}>>}
     */
    async loadPlannerTodoList(projectId) {
      if (typeof projectId !== "string" || projectId.trim() === "") return [];
      if (plannerTodos.has(projectId)) return service.plannerTodoList(projectId);
      try {
        const store = await service.ready;
        const row = store.db.prepare("SELECT todos_json FROM planner_todos WHERE project_id = ?").get(projectId);
        const parsed = row?.todos_json ? JSON.parse(row.todos_json) : [];
        const normalized = (Array.isArray(parsed) ? parsed : [])
          .filter((item) => item && typeof item.content === "string" && item.content.trim() !== "")
          .map((item) => ({
            content: item.content.trim(),
            status: ["pending", "in_progress", "completed"].includes(item.status) ? item.status : "pending",
          }));
        plannerTodos.set(projectId, normalized);
        return normalized.map((item) => ({ ...item }));
      } catch {
        return [];
      }
    },
    /**
     * 读取 planner 的跨唤醒待办（projectId 维度）。
     * @returns {Array<{content: string, status: string}>} 空数组表示尚未写过。
     */
    plannerTodoList(projectId) {
      const list = plannerTodos.get(projectId);
      return Array.isArray(list) ? list.map((item) => ({ ...item })) : [];
    },
    /**
     * 写入 planner 的跨唤醒待办（整表替换，同步写内存并异步落盘 SQLite）。
     * @param {string} projectId
     * @param {Array<{content: string, status: string}>} list
     */
    setPlannerTodoList(projectId, list) {
      if (typeof projectId !== "string" || projectId.trim() === "") {
        throw new Error("exploration-runtime: setPlannerTodoList 需要 projectId");
      }
      const normalized = (Array.isArray(list) ? list : [])
        .filter((item) => item && typeof item.content === "string" && item.content.trim() !== "")
        .map((item) => ({
          content: item.content.trim(),
          status: ["pending", "in_progress", "completed"].includes(item.status) ? item.status : "pending",
        }));
      plannerTodos.set(projectId, normalized);
      void service.ready
        .then((store) => store.runSerial((db) => {
          db.prepare(
            `INSERT INTO planner_todos (project_id, todos_json, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(project_id) DO UPDATE SET
               todos_json = excluded.todos_json, updated_at = excluded.updated_at`,
          ).run(projectId, JSON.stringify(normalized), new Date().toISOString());
        }))
        .catch(() => { /* 持久化失败不阻断内存缓存更新 */ });
    },

    /**
     * WakeHub：等待某个项目的指定角色被事件唤醒，或超时兜底返回。
     * @param {string} projectId
     * @param {string} role
     * @param {number} timeoutMs
     * @returns {Promise<boolean>} true 表示事件唤醒，false 表示超时兜底。
     */
    waitWake(projectId, role, timeoutMs = 15_000) {
      const key = `${projectId}:${role}`;
      return new Promise((resolve) => {
        let settled = false;
        let timer = null;
        const onWake = () => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          const set = wakeWaiters.get(key);
          if (set) {
            set.delete(onWake);
            if (set.size === 0) wakeWaiters.delete(key);
          }
          resolve(true);
        };
        let set = wakeWaiters.get(key);
        if (!set) {
          set = new Set();
          wakeWaiters.set(key, set);
        }
        set.add(onWake);
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          const cur = wakeWaiters.get(key);
          if (cur) {
            cur.delete(onWake);
            if (cur.size === 0) wakeWaiters.delete(key);
          }
          resolve(false);
        }, Math.max(50, Number(timeoutMs) || 15_000));
        if (typeof timer.unref === "function") timer.unref();
      });
    },

    /**
     * WakeHub：立即唤醒某个项目下等待中的角色协程。
     * @param {string} projectId
     * @param {string|string[]|null} roles - 为空时唤醒该项目全部角色。
     */
    notifyWake(projectId, roles = null) {
      if (!projectId) return;
      const targets = roles == null
        ? ROLES
        : (Array.isArray(roles) ? roles : [roles]);
      for (const role of targets) {
        const key = `${projectId}:${role}`;
        const set = wakeWaiters.get(key);
        if (!set || set.size === 0) continue;
        for (const fn of [...set]) fn();
      }
      service.emitProjectPulse(projectId, "wake");
    },

    /** 订阅某个项目的实时脉冲通知（供 SSE 推送前端刷新）。 */
    onProjectPulse(projectId, listener) {
      if (!projectId || typeof listener !== "function") return () => {};
      let set = projectPulseListeners.get(projectId);
      if (!set) {
        set = new Set();
        projectPulseListeners.set(projectId, set);
      }
      set.add(listener);
      return () => {
        const cur = projectPulseListeners.get(projectId);
        if (!cur) return;
        cur.delete(listener);
        if (cur.size === 0) projectPulseListeners.delete(projectId);
      };
    },

    /** 发送项目级实时脉冲通知（由 scheduler/feed/wake 触发）。 */
    emitProjectPulse(projectId, kind = "update") {
      if (!projectId) return;
      const set = projectPulseListeners.get(projectId);
      if (!set || set.size === 0) return;
      const evt = { kind, at: new Date().toISOString() };
      for (const fn of [...set]) {
        try { fn(evt); } catch { /* 单个订阅者异常不影响其他订阅者 */ }
      }
    },

    /** 内存级流式可见文本（避免每 250ms 写 SQLite 写锁）。 */
    setStreamPartialMemory(runId, attemptId, { text, chunkIndex = 0, updatedAt = new Date().toISOString() } = {}) {
      if (!runId || !attemptId) return;
      let byAttempt = streamPartialsMemory.get(runId);
      if (!byAttempt) {
        byAttempt = new Map();
        streamPartialsMemory.set(runId, byAttempt);
      }
      byAttempt.set(attemptId, {
        attempt_id: attemptId,
        text: String(text ?? ""),
        chunk_index: Number(chunkIndex) || 0,
        updated_at: updatedAt,
      });
    },
    clearStreamPartialMemory(runId, attemptId = null) {
      if (!runId) return;
      if (!attemptId) {
        streamPartialsMemory.delete(runId);
        return;
      }
      const byAttempt = streamPartialsMemory.get(runId);
      if (!byAttempt) return;
      byAttempt.delete(attemptId);
      if (byAttempt.size === 0) streamPartialsMemory.delete(runId);
    },
    listStreamPartialMemory(runId) {
      const byAttempt = streamPartialsMemory.get(runId);
      if (!byAttempt || byAttempt.size === 0) return [];
      return [...byAttempt.values()].sort((a, b) => String(a.updated_at).localeCompare(String(b.updated_at)));
    },

    /**
     * 追加一条工作记忆（MemWalker 轨迹）。
     *
     * 库表 working_memory 是持久审计面；这里是同步内存镜像，供 system prompt 每轮
     * 组装时直接渲染（section text 是同步函数，读不了库）。两者由调用方同时写入。
     * @param {string|null} runId
     * @param {{ kind: string, nodeId: string, summary?: string, cursor?: string|null }} entry
     */
    appendWorkingMemory(runId, { kind, nodeId, summary = "", cursor = null } = {}) {
      if (typeof runId !== "string" || runId === "") return;
      const list = workingMemoryByRun.get(runId) ?? [];
      list.push({
        kind: String(kind ?? ""),
        nodeId: String(nodeId ?? "").slice(0, 200),
        summary: String(summary ?? "").replace(/\s+/g, " ").slice(0, 160),
        cursor: cursor == null ? null : String(cursor).slice(0, 120),
        at: new Date().toISOString(),
      });
      // 有界：只留最近 N 条（论文的工作记忆同样截断到上下文窗口内）。
      if (list.length > WORKING_MEMORY_MAX_ENTRIES) list.splice(0, list.length - WORKING_MEMORY_MAX_ENTRIES);
      workingMemoryByRun.set(runId, list);
      workingMemoryTotalByRun.set(runId, (workingMemoryTotalByRun.get(runId) ?? 0) + 1);
    },
    /** 读取某次运行的工作记忆（最近优先，返回副本）。 */
    workingMemoryOf(runId) {
      if (typeof runId !== "string" || runId === "") return [];
      return (workingMemoryByRun.get(runId) ?? []).map((entry) => ({ ...entry }));
    },
    /** 读取某次运行累计写入的工作记忆总条数（单调递增）。 */
    workingMemoryCountOf(runId) {
      if (typeof runId !== "string" || runId === "") return 0;
      return workingMemoryTotalByRun.get(runId) ?? (workingMemoryByRun.get(runId)?.length ?? 0);
    },
    /** 清空某次运行的工作记忆（run 终态时调用）。 */
    clearWorkingMemory(runId) {
      if (typeof runId !== "string" || runId === "") return false;
      workingMemoryTotalByRun.delete(runId);
      return workingMemoryByRun.delete(runId);
    },

    /* ── exploration-domain 操作透出面（业务工具与宿主 API 共用） ──
       语义以 Sorne 原文为准（port 副本与 Sorne lib/store/{attempts,scope}.mjs 逐字节一致，
       cmp 实测），本模块不做任何包装改写。 */
    domain: {
      /** 工具网关（#26；register/start/complete/mark_unknown/resolve/cancel，attempts.mjs:1244）。 */
      toolGateway: (payload) => toolGateway(pctx, payload),
      /** 进展/阻塞/完成建议（attempts.mjs:1033）。 */
      reportProgress: (payload) => reportProgress(pctx, payload),
      /** 派发（条件领取 + 幂等；attempts.mjs:595）。 */
      dispatchAttempt: (payload) => dispatchAttempt(pctx, payload),
      /** 项目范围当前版本判定（scope.mjs:171）。 */
      evaluateTarget: (payload) => evaluateTarget(null, payload),
      /** 项目面（record-service.mjs:1184/1363）。 */
      createProject: (payload) => createProject(pctx, payload),
      getProjectScope: (payload) => getProjectScope(pctx, payload),
      deleteProject: (payload) => deleteProject(pctx, payload),
      updateProjectLifecycle: (payload) => updateProjectLifecycle(pctx, payload),
      archiveProject: (payload) => archiveProject(pctx, payload),
      unarchiveProject: (payload) => unarchiveProject(pctx, payload),
      purgeProjectFiles: (payload) => purgeProjectFiles(pctx, payload),
      renameProject: (payload) => renameProject(pctx, payload),
      createScopeRevision: (payload) => createScopeRevision(pctx, payload),
      mergeAssets: (payload) => mergeAssets(pctx, payload),
      updateAsset: (payload) => updateAsset(pctx, payload),
      createRequirementVersion: (payload) => createRequirementVersion(pctx, payload),
      listRequirementVersions: (payload) => listRequirementVersions(pctx, payload),
      /** 按编号读取持久记录（records-read.mjs:758）。 */
      getRecord: (payload) => getRecord(pctx, payload),
      /** 执行状态清扫（停止立即生效/租约到期；attempts.mjs:369）。 */
      sweepExecutionState: (projectId) => sweepExecutionState(pctx, projectId),
      /**
       * 孤儿意图对账：attempt 已终态但意图仍停在 running 的历史遗留
       *（sweep 只扫有活跃 attempt 的，够不到这些）。此前该函数导出后从未被调用，
       * 实测累积 346 条（PRJ-0008 278 / PRJ-0009 68）永远显示「执行中」。
       * 分批（默认 8/轮）：对账会把意图退回 queued 触发下一轮派发，
       * 一次全放会瞬间打满并发上限。
       */
      reconcileProjectOrphans: (projectId, options) => reconcileProjectOrphans(pctx, projectId, options),
    },
  };

  // evaluateTarget 第一参数是裸 db 句柄；对外透出面收窄为 { projectId, target }，
  // 内部经 ready 句柄取 db（读操作；scope.mjs evaluateTarget 为同步只读查询）。
  service.domain.evaluateTarget = async ({ projectId, target }) => {
    const store = await service.ready;
    return store.runSerial((db) => evaluateTarget(db, { projectId, target }));
  };

  return service;
}

/** 默认数据子目录名（<dshHomePath>/exploration；config.dataDir 可覆盖）。 */
export const DEFAULT_DATA_DIR_SEGMENT = "exploration";

/** 以 dshHomePath 拼默认数据目录（注入函数由 app-boot 提供，boot/app-boot/src/index.ts:1223）。 */
export function defaultDataDir(dshHomePath) {
  if (typeof dshHomePath !== "function") {
    throw new Error("exploration-runtime: 缺少 dshHomePath 注入（app-boot ctx.provide('dshHomePath')）；数据目录一律显式注入，不做环境变量/家目录兜底");
  }
  return dshHomePath(DEFAULT_DATA_DIR_SEGMENT);
}

/** 路径拼接便利导出（测试与宿主展示用；业务路径权威来自注入）。 */
export function joinDataDir(dataDir, ...segments) {
  return join(dataDir, ...segments);
}
