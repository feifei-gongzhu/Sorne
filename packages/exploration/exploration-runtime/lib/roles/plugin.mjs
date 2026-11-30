/**
 * 角色插件工厂（T07 主段）—— 每个角色一个 cordis 插件，挂进对应 agentPreset 的
 * plugins 行；预设激活时在预设作用域应用一次，加入该预设的 Agent 经作用域链看到
 * 角色提示与工具（child-agent.ts:187-203 同范式：presets.mount(childCtx, id) →
 * 预设子树行在 Agent 创建窗口生效）。
 *
 * apply 做三件事：
 *   1. 角色提示：占用 `deployment:persona-prefix` 槽位——预设遮蔽部署 persona 的
 *      官方机制（packages/core/system-prompt/src/index.ts:191-195 注释；
 *      child-agent.ts:211-216 同名注册即替换）；
 *   2. 角色工具目录：经 ctx.tools.register 注册该角色已接线条目（when 限定已绑定
 *      项目会话的 Agent；requiresAttempt 条目再限 attempt 模式）；
 *   3. 收紧面：restrictNetworkTools（web_fetch/web_search 对角色 deny）+ subagent
 *      委托工具 deny-if-present（角色会话禁用 subagent 语义：会话头不带 origin——
 *      session 层仅接受 'subagent'/undefined，core/session/src/index.ts:126-127；
 *      角色身份由 agentPreset 头字段承载，ROLE_ORIGINS 为业务记录侧运行标识）。
 */
import { registerBusinessTools } from "../business-tools.mjs";
import { ROLE_PROMPTS } from "./prompts.mjs";

/** subagent 委托面工具名（dsh-subagent/tool-subagent/tool-subagent-control 注册面）。 */
const SUBAGENT_TOOLS = Object.freeze([
  "subagent", "subagent_fork", "send_message", "list_agents", "team_send_message",
]);

/**
 * 本次 run 的意图/待办/工作记忆段正文（system prompt 尾部增补）。
 *
 * 为什么放 system 而不是 user：ARTEX agent/worker.go:386-420 的取舍是——worker 的
 * 「意图 + 意图锚定资产原始数据 + 启动指令」每次 run 重新拼进 system，因为 system
 * 不吃 compaction：长 run 里意图永远在场，续跑时也不依赖 transcript 历史是否还留着
 * 那条首消息。代价是 system 混入 per-intent 易变数据、失去跨意图缓存复用，这是刻意
 * 的取舍（意图丢失比省 token 严重得多）。
 *
 * 工作记忆（MemWalker §3.3）同理放这里：它每轮都在长，必须每轮重新渲染才能反映最新
 * 轨迹；section text 是同步函数，所以读的是 runtime 的内存镜像（库表是审计面）。
 *
 * 对照 planner：它的态势块留在 user turn（可降级、容忍 stale，压掉无碍）——因为
 * planner 本身就是产意图的那个，没有单条 mandate。两者的分叉是有意的。
 */
function renderRunContextSection(service, agent) {
  const context = service.runContextOf?.(agent);
  if (context === undefined) return "";
  // 静态系统段只放单次 run 内恒定不变的内容（约束/提示、本次意图、跨唤醒待办）：
  // 绝不混入每步变化的 workingMemory，确保 LLM Prefix KV Cache 100% 稳定命中。
  return [context.policyBlock, context.intentBlock, context.todos]
    .filter((part) => typeof part === "string" && part.trim() !== "")
    .join("\n\n");
}

/**
 * 动态工作记忆快照（MemWalker §3.3）：走 systemPrompt.context() 进入历史尾部，
 * 仅在长 run（≥6 条）且跨 8 条步长或发生 Compaction（contentGeneration 变化）时刷新，
 * 既保住 Prefix KV Cache，又避免短任务多余开销与长任务 Compaction 后失忆。
 */
const wmSnapshotCache = new WeakMap(); // agent -> { bucket, generation, text }
function renderDynamicWorkingMemory(service, agent) {
  const context = service.runContextOf?.(agent);
  if (context === undefined || !context.runId) return "";
  const entries = service.workingMemoryOf?.(context.runId) ?? [];
  const totalCount = service.workingMemoryCountOf?.(context.runId) ?? entries.length;
  if (totalCount < 6 || entries.length === 0) return "";
  const generation = agent?.session?.surface?.contentGeneration ?? 0;
  const bucket = Math.floor(totalCount / 8);
  const cached = wmSnapshotCache.get(agent);
  if (cached && cached.bucket === bucket && cached.generation === generation) {
    return cached.text;
  }
  const text = renderWorkingMemoryText(service, context.runId);
  wmSnapshotCache.set(agent, { bucket, generation, text });
  return text;
}

/**
 * 工作记忆 → 可读文本（最近优先，超出上限丢最早的并显式标注）。
 *
 * MemWalker §3.3：工作记忆是「访问过哪些节点」的轨迹记录，不是原文副本；消融掉它
 * 实测掉 5–13% 准确率，因为回溯后模型要靠它保持方向感。
 */
function renderWorkingMemoryText(service, runId) {
  const entries = service.workingMemoryOf?.(runId) ?? [];
  if (entries.length === 0) return "";
  const kindLabel = {
    open: "打开", children: "列子节点", search: "检索", follow: "顺关系",
    parent: "回父节点", evidence: "读证据", record: "读记录", blob: "读原件",
  };
  return [
    "【本次轨迹（工作记忆，最近优先）】",
    ...entries.map((entry) => `- [${kindLabel[entry.kind] ?? entry.kind}] ${entry.nodeId}`
      + (entry.cursor ? ` @${entry.cursor}` : "")
      + (entry.summary ? `：${entry.summary}` : "")),
  ].join("\n");
}

/**
 * 构造一个角色插件。
 * @param {{ role: string }} input - 角色名（prompts.mjs ROLE_PROMPTS 的键）。
 */
export function makeRolePlugin({ role }) {
  const prompt = ROLE_PROMPTS[role];
  if (typeof prompt !== "string") throw new Error(`exploration-runtime: 未知角色提示：${role}`);
  return {
    name: `exploration-role-${role}`,
    inject: ["exploration", "systemPrompt", "tools"],
    apply(ctx, config = {}) {
      const service = ctx.exploration;
      if (service === undefined) {
        throw new Error(`exploration-runtime: 角色 ${role} 需要 ctx.exploration 服务（exploration-runtime 行先于预设行挂载）`);
      }
      // 角色提示：占用部署 persona 槽位（预设作用域内遮蔽全局同名 section）。
      // text 传函数 → 每次组装取当前值：UI 修改/恢复默认即时生效，无需重启。
      const staticPrompt = typeof config.prompt === "string" && config.prompt.trim() ? config.prompt : prompt;
      const disposePrompt = ctx.systemPrompt.section({
        name: "deployment:persona-prefix",
        order: ctx.systemPrompt.getSectionOrder("DEPLOYMENT_PERSONA_PREFIX"),
        text: () => service.resolveRolePrompt(role) ?? staticPrompt,
      });
      // 本次 run 的意图/待办段：每次组装按 AssembleContext.agent 现取（core/
      // system-prompt/src/index.ts:41-48 的 AssembleContext 含 agent，与工具管线
      // 绑定的是同一对象身份）。空内容贡献空串，不产生空段落。
      const disposeRunContext = ctx.systemPrompt.section({
        name: "exploration:run-context",
        // persona 之后、其余运行期上下文之前：意图是 worker 的贯穿不变量。
        order: ctx.systemPrompt.getSectionOrder("DEPLOYMENT_PERSONA_PREFIX") + 1,
        interpolate: false,
        text: (assemblyContext) => renderRunContextSection(service, assemblyContext?.agent),
      });
      const disposeWorkingMemory = typeof ctx.systemPrompt.context === "function"
        ? ctx.systemPrompt.context({
            name: "exploration:working-memory",
            order: 200,
            text: (assemblyContext) => renderDynamicWorkingMemory(service, assemblyContext?.agent),
          })
        : undefined;
      // 角色工具目录 + 作用域收紧（restrict 要求 scoped ctx；预设激活作用域即 scope）。
      const disposeTools = registerBusinessTools(ctx, service, { role });
      const disposeNetwork = service.restrictNetworkTools(ctx);
      // subagent 语义禁用：仅 deny 当前已注册的委托工具（组合未挂 subagent 时名单内
      // 名字不存在——tools.restrict 拒绝未知名，故按可见性过滤）。
      const visible = new Set(ctx.tools.definitions().map((definition) => definition.name));
      const denyList = SUBAGENT_TOOLS.filter((name) => visible.has(name));
      const disposeSubagent = denyList.length > 0 ? ctx.tools.restrict({ deny: denyList }) : undefined;
      // 观测面（组合启动测试断言用）。
      service.noteRoleMount(role, { tools: disposeTools !== undefined, networkRestricted: true, subagentDenied: denyList });
      return () => {
        disposePrompt();
        disposeRunContext();
        disposeWorkingMemory?.();
        disposeTools();
        disposeNetwork();
        disposeSubagent?.();
      };
    },
  };
}
