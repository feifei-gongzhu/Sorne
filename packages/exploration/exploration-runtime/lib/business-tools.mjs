/**
 * 业务工具注册（T09 主段）—— 角色目录条目 → 原生 ToolDefinition（ctx.tools.register）。
 *
 * 依据（契约第二章 5、第八章）：
 *   - 工具目录经 `ctx.tools.register(definition, {when})` 注册
 *     （packages/core/tools/src/index.ts:128-153；同名冲突拒绝、run_code 保留）；
 *   - ToolDefinition 必须声明 output { schema, render }（index.ts:130-136）；
 *   - `when` 是步时激活条件（contracts.ts:115-124）：本运行时用它把业务工具可见性
 *     限定在已绑定项目会话的 Agent（未绑定 Agent 看不到业务工具）；
 *     角色级细分（每角色挂载哪些条目）属角色预设段。
 *
 * 网关关系：业务工具的 execute 只执行领域操作本身；登记（register/start）与落定
 * （complete/mark_unknown/cancel）由全局网关监听统一承担（lib/gateway.mjs）——
 * executor 统一进入业务网关，工具自身不再（也不得）重复调用 toolGateway，否则
 * 同一调用会登记两行（§10.2 一调用一 TC 编号）。
 */

/** 工具输出渲染：业务回执是持久回执 JSON（含 gate/tool_call 等编号字段），紧凑序列化避免多余空白占 Token。 */
function renderBusinessValue(value) {
  return [{ type: "text", text: JSON.stringify(value ?? null) }];
}

/**
 * 目录条目 → 原生 ToolDefinition。
 * @param {object} entry - WIRED_ENTRIES 条目（name/description/parameters/execute）。
 * @param {object} service - exploration 运行时服务。
 */
export function businessToolDefinition(entry, service) {
  if (typeof entry?.name !== "string" || !entry.name.trim()) {
    throw new Error("exploration-runtime: 业务工具条目缺少 name");
  }
  if (typeof entry.execute !== "function") {
    throw new Error(`exploration-runtime: 业务工具 ${entry.name} 缺少 execute`);
  }
  return {
    name: entry.name,
    description: entry.description ?? "",
    parameters: entry.parameters ?? { type: "object", properties: {} },
    output: {
      schema: { type: "object" },
      render: (args, value) => renderBusinessValue(value),
    },
    async execute(args, exec) {
      const binding = service.bindingOf(exec?.agent);
      if (binding === undefined) {
        // when 条件之外的双保险：未绑定 Agent 不应见到/调用业务工具。
        throw new Error(
          `业务工具 ${entry.name} 只能在绑定的项目会话内执行（exploration 绑定缺失；§11.1 project_id/actor 以绑定为准）`,
        );
      }
      if (entry.requiresAttempt === true && binding.mode !== "attempt") {
        throw new Error(
          `业务工具 ${entry.name} 需要 Attempt 执行权（attemptId + fencingToken；§10.2）`,
        );
      }
      // 业务回执是无 side-channel 的 JSON 信封（含持久编号）：经 JSON 往返收敛为
      // lossless JSON（管线校验 output 值，undefined 槽位等 JS 侧噪声在此剔除）。
      return JSON.parse(JSON.stringify(await entry.execute(args, { service, exec, binding }) ?? null));
    },
  };
}

/**
 * 注册已接线条目到 ctx.tools（角色插件在预设作用域内按角色调用）。
 * @param {object} ctx - 宿主上下文（须提供 ctx.tools.register）。
 * @param {object} service - exploration 运行时服务。
 * @param {{ role?: string }} [options] - role 给定时只注册该角色的条目。
 * @returns 注销函数（逐条 dispose）。
 */
export function registerBusinessTools(ctx, service, { role } = {}) {
  const disposers = [];
  for (const entry of service.catalog.wiredEntries) {
    if (role !== undefined && !entry.roles.includes(role)) continue;
    disposers.push(
      ctx.tools.register(businessToolDefinition(entry, service), {
        when: ({ agent }) => {
          const binding = service.bindingOf(agent);
          if (binding === undefined) return false;
          return entry.requiresAttempt !== true || binding.mode === "attempt";
        },
      }),
    );
  }
  return () => {
    for (const dispose of disposers) dispose();
  };
}
