/**
 * 业务工具网关 —— 原生 tools/pre-execute 前置闸门与 tools/result 落定（T09 主段）。
 *
 * 落点依据（契约第八章 / 报告 4.2 修正行）：
 *   - `tools/pre-execute` waterfall 覆盖根调用、PTC 嵌套调用与 MCP 工具
 *     （packages/core/tools/src/pipeline.ts:199-202；本监听器以 prepend 挂载，
 *     先于其他可扩展策略，避免沙箱 ask/批准路径绕过业务闸门）；
 *   - `tools/result`（emit）对每条执行的最终结果恰好通知一次
 *     （pipeline.ts finish→notifyResult，含派发前取消的 final-result 路径），
 *     在此把网关登记行落定，避免 post-execute 只覆盖 post-result 的缺口。
 *
 * 语义边界：网关校验（范围/前提/租约/fencing/幂等/并发/预算）完全由
 * exploration-domain 的 toolGateway 承担（lib/store/attempts.mjs:1244，Sorne 原文
 * 逐字节一致，cmp 实测）；本模块只做三件事：
 *   1. 判定调用是否属于项目会话（service.bindingOf(exec.agent)）；
 *   2. 把原生 ToolExecution（name/arguments/agent）翻译为网关载荷
 *      （toolName/args/targets/session，targets 提取与 attempts.mjs extractTargets
 *      逐语义一致——原文未导出，此处按原文规则复制并注明出处）；
 *   3. 把领域 ApiError（lib/errors.mjs §20.1 机器可区分码）翻译为
 *      PreToolDecision deny（contracts.ts:357-361），把 ToolExecutionResult 翻译为
 *      网关落定动作（succeeded/failed/mark_unknown/cancel）。
 *
 * 落定动作映射（§10.2）：
 *   - 成功 → complete { outcome: 'succeeded', touchedTargets }（§17 事后逐目标判定）；
 *   - ABORTED（工具体已启动后取消）→ mark_unknown（无法判断外部操作是否完成）；
 *   - ABORTED_BEFORE_DISPATCH（派发前取消）→ cancel（执行者取消，无外部效果）；
 *   - 其他失败 → complete { outcome: 'failed', error }。
 */
import { toolGateway } from "@deepseek-ai/exploration-domain/lib/store/attempts.mjs";
import { checkActionTargets } from "@deepseek-ai/exploration-domain/lib/store/scope.mjs";

/** 原生未受控网络工具（packages/web/tool-web/src/index.ts:2,40,42 注册名）。
 *  原生沙箱/审批词汇不含网络（packages/sandbox/sandbox/src/index.ts:26-30），且无
 *  域授权机制——项目会话内一律拒绝，采集经登记过闸的业务工具替代（报告 13.1）。 */
export const NETWORK_TOOLS = Object.freeze(new Set(["web_fetch", "web_search"]));

/** 必须携带有效目标的工具：禁止以空 targets 跳过范围闸门。 */
const REQUIRED_TARGET_TOOLS = Object.freeze(new Set(["http_request"]));

/** Shell 工具名集合：对其命令串做 best-effort 网络目标提取并过范围闸门。 */
const SHELL_TOOLS = Object.freeze(new Set(["bash", "shell", "exec_command"]));

/** 公开漏洞情报域名白名单（与 prompts.mjs 约定对齐：允许 bash+curl 查公开情报）。 */
export const PUBLIC_INTEL_HOSTS = Object.freeze(new Set([
  "api.github.com",
  "github.com",
  "raw.githubusercontent.com",
  "services.nvd.nist.gov",
  "nvd.nist.gov",
  "cve.mitre.org",
  "cveawg.mitre.org",
  "api.osv.dev",
  "osv.dev",
]));

function publicIntelHosts() {
  const extra = String(process.env.DSH_EXPLORATION_INTEL_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  if (extra.length === 0) return PUBLIC_INTEL_HOSTS;
  return new Set([...PUBLIC_INTEL_HOSTS, ...extra]);
}

function hostOfTarget(target) {
  const text = String(target ?? "").trim();
  if (!text) return "";
  try {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(text)) {
      return new URL(text).hostname.toLowerCase();
    }
    return new URL(`http://${text}`).hostname.toLowerCase();
  } catch {
    return text.toLowerCase();
  }
}

/**
 * 从 shell 命令中做 best-effort 网络目标提取（URL 与常见网络/探测命令的目标主机）。
 * 公开漏洞情报白名单主机不纳入受限目标，以便 bash + curl 查 GitHub Advisories / NVD。
 */
export function extractBashTargets(command) {
  if (typeof command !== "string" || command.trim() === "") return [];
  const allowIntel = publicIntelHosts();
  const seen = new Set();
  const out = [];
  const add = (raw) => {
    const cleaned = String(raw ?? "").trim().replace(/^['"`(]+|['"`),;]+$/g, "");
    if (!cleaned) return;
    const host = hostOfTarget(cleaned);
    if (!host || allowIntel.has(host)) return;
    if (seen.has(cleaned)) return;
    seen.add(cleaned);
    out.push(cleaned);
  };

  // 1. 提取所有显式 http(s):// URL
  const urlRe = /https?:\/\/[^\s"'`<>|;)]+/gi;
  for (const match of command.matchAll(urlRe)) {
    add(match[0]);
  }

  // 2. 提取常见网络探测/连接命令后的非选项主机/IP 目标（如 nmap/nc/ping/dig/ssh/curl 无 scheme）
  const segments = command.split(/(?:&&|\|\||;|\||\n)/);
  const netCmds = new Set([
    "curl", "wget", "nc", "ncat", "netcat", "nmap", "ping", "dig", "host",
    "nslookup", "ssh", "scp", "telnet", "httpx", "nuclei", "sqlmap", "ffuf",
    "gobuster", "nikto",
  ]);
  // 这些选项后紧跟的是非目标参数（header / data / output / user / method 等），需跳过
  const skipValueFlags = new Set([
    "-H", "--header", "-d", "--data", "--data-raw", "--data-binary", "-X", "--request",
    "-o", "--output", "-O", "-u", "--user", "-A", "--user-agent", "-b", "--cookie",
    "-c", "--cookie-jar", "-e", "--referer", "-F", "--form", "-m", "--max-time",
    "-w", "--write-out", "-p", "--port", "-i", "-l", "-t", "-T", "-r", "-f",
  ]);
  const hostOrIpRe = /^(?:\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?|(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}(?::\d{1,5})?(?:\/\S*)?)$/;
  for (const seg of segments) {
    const tokens = seg.trim().match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g);
    if (!tokens || tokens.length < 2) continue;
    const cmd = tokens[0].replace(/^.*\//, "").toLowerCase();
    if (!netCmds.has(cmd)) continue;
    for (let i = 1; i < tokens.length; i += 1) {
      const tok = tokens[i].replace(/^['"]|['"]$/g, "");
      if (!tok) continue;
      if (tok.startsWith("-")) {
        if (skipValueFlags.has(tok)) i += 1;
        continue;
      }
      if (/^https?:\/\//i.test(tok)) {
        add(tok);
        continue;
      }
      const candidate = cmd === "ssh" || cmd === "scp"
        ? tok.replace(/^[^@]+@/, "").split(":")[0]
        : tok;
      if (hostOrIpRe.test(candidate)) {
        add(candidate);
      }
    }
  }
  return out;
}

/**
 * 目标提取（与 attempts.mjs extractTargets 同语义）：
 * 始终合并 args 中的 url / urls / target / targets 与显式 explicit（去重保序），
 * 绝不允许 explicit: [] 或伪造 targets 屏蔽真实参数里的目标。
 */
export function extractTargets(args, explicit) {
  const out = [];
  const seen = new Set();
  const push = (t) => {
    if (typeof t !== "string") return;
    if (seen.has(t)) return;
    seen.add(t);
    out.push(t);
  };
  if (args && typeof args === "object") {
    push(args.url);
    if (Array.isArray(args.urls)) args.urls.forEach(push);
    if (Array.isArray(args.targets)) {
      for (const t of args.targets) {
        if (typeof t !== "string") throw new TypeError("targets 的成员必须是字符串（URL 或主机）");
        push(t);
      }
    }
    if (typeof args.target === "string") push(args.target);
  }
  if (Array.isArray(explicit)) {
    for (const t of explicit) {
      if (typeof t !== "string") throw new TypeError("targets 的成员必须是字符串（URL 或主机）");
      push(t);
    }
  } else if (explicit !== undefined && explicit !== null) {
    if (typeof explicit !== "string") throw new TypeError("targets 必须是字符串数组或单个字符串");
    push(explicit);
  }
  return out;
}

/** 领域错误 → PreToolDecision deny（保留 §20.1 机器可区分码）。 */
function denyFromApiError(error, phase) {
  const code = typeof error?.code === "string" ? error.code : "INTERNAL_ERROR";
  const message = `exploration-gateway（${phase}被拒）：${error?.message ?? String(error)}`;
  return { kind: "deny", reason: message, info: { name: "exploration-gateway", code } };
}

/**
 * 项目角色放行未受控网络工具。
 *
 * 产品决策（用户明确要求）：角色会话允许 web_fetch / web_search 自由访问互联网，
 * 用于查阅漏洞情报、厂商公告与公开资料。放开后的已知取舍：
 *   1. scope 白名单不再约束这两个工具——它们可以访问授权范围之外的地址；
 *   2. 其结果不进入 captures / Manifest，无法作为可复核证据。
 * 因此证据类结论仍须经 http_request 采集，复核者才能引用不可变 Manifest。
 */
function allowNetworkTool(binding, toolName) {
  return {
    kind: "allow",
    reason:
      `exploration-gateway：项目会话（project ${binding.session.project_id}，角色 ${binding.session.role}）` +
      `放行网络工具 ${toolName}（用户已明确允许联网查阅）。注意：该调用不受授权范围约束，` +
      `结果不进入证据链；作为结论依据时须改用 http_request 采集。`,
    info: { name: "exploration-gateway", code: "NETWORK_TOOL_ALLOWED" },
  };
}

/**
 * `tools/pre-execute` 监听器本体。
 * @param {object} service - exploration 运行时服务（createRuntime 产物）。
 * @param {object} exec - ToolExecution（name/arguments/agent/signal）。
 * @param {() => Promise<unknown>} next - 放行委托（waterfall 下一环）。
 * @returns PreToolDecision。
 */
export async function gatewayPreExecute(service, exec, next) {
  const binding = service.bindingOf(exec?.agent);
  if (binding === undefined) return next();
  const toolName = String(exec.name ?? "");

  if (NETWORK_TOOLS.has(toolName)) {
    return allowNetworkTool(binding, toolName);
  }

  // 从工具真实入参提取全部目标（绝不把模型自报的 targets 当作可屏蔽 url/target 的特权覆盖）。
  let targets;
  try {
    targets = extractTargets(exec.arguments);
    if (SHELL_TOOLS.has(toolName)) {
      const cmd = typeof exec.arguments?.command === "string"
        ? exec.arguments.command
        : typeof exec.arguments?.cmd === "string"
          ? exec.arguments.cmd
          : "";
      const bashTargets = extractBashTargets(cmd);
      if (bashTargets.length > 0) {
        targets = extractTargets({ targets }, bashTargets);
      }
    }
  } catch (error) {
    return {
      kind: "deny",
      reason: `exploration-gateway：targets 载荷非法：${error?.message ?? String(error)}`,
      info: { name: "exploration-gateway", code: "BAD_REQUEST" },
    };
  }

  if (REQUIRED_TARGET_TOOLS.has(toolName) && targets.length === 0) {
    return {
      kind: "deny",
      reason: `exploration-gateway：工具 ${toolName} 缺少目标 URL，拒绝绕过范围闸门`,
      info: { name: "exploration-gateway", code: "BAD_REQUEST" },
    };
  }

  if (binding.mode === "project") {
    // 无 Attempt 的项目角色：范围逐目标闸门（§17 动作前校验；denied → SCOPE_DENIED、
    // pending → SCOPE_UNRESOLVED，均由 checkActionTargets 抛出）。缺少目标范围不默认可操作。
    // ARTEX 拦截规则同构：resource_policy.scope_enforcement === false 时停用范围闸门。
    try {
      const store = await service.ready;
      await store.runSerial((db) => {
        const project = db
          .prepare("SELECT resource_policy FROM projects WHERE id = ?")
          .get(binding.session.project_id);
        let scopeOff = false;
        try {
          scopeOff = project?.resource_policy
            ? JSON.parse(project.resource_policy).scope_enforcement === false
            : false;
        } catch { scopeOff = false; }
        if (scopeOff) return;
        checkActionTargets(db, {
          projectId: binding.session.project_id,
          targets,
          phase: `工具调用 ${toolName} 前置闸门`,
        });
      });
    } catch (error) {
      return denyFromApiError(error, `工具 ${toolName} 前置范围闸门`);
    }
    return next();
  }

  // attempt 模式：register（范围/前提/租约/fencing/幂等/并发/预算全量过闸，登记 planned）
  // → start（§17 逐跳：对声明目标集重申并按当前范围版本复检，转 running）。
  let registered;
  try {
    registered = await service.domain.toolGateway({
      session: binding.session,
      action: "register",
      attemptId: binding.attemptId,
      fencingToken: binding.fencingToken,
      toolName,
      args: exec.arguments,
      targets,
    });
  } catch (error) {
    return denyFromApiError(error, `工具 ${toolName} 网关登记`);
  }
  const toolCallId = registered.tool_call.id;
  try {
    await service.domain.toolGateway({
      session: binding.session,
      action: "start",
      attemptId: binding.attemptId,
      toolCallId,
      fencingToken: binding.fencingToken,
      targets,
    });
  } catch (error) {
    // 启动被拒：登记行落定为取消（planned 可取消；不掩盖拒绝原因）。
    await service.domain.toolGateway({
      session: binding.session,
      action: "cancel",
      attemptId: binding.attemptId,
      toolCallId,
      fencingToken: binding.fencingToken,
      reason: `启动闸门拒绝：${error?.message ?? String(error)}`,
    }).catch(() => {});
    return denyFromApiError(error, `工具 ${toolName} 网关启动`);
  }
  service.markPending(exec, { binding, toolCallId, targets });
  return next();
}

/**
 * `tools/result` 监听器本体：把在途网关调用落定（一次性；fire-and-forget，
 * 失败仅告警——迟到落定失败由 sweep 的租约到期语义兜底，attempts.mjs §16.4）。
 * @returns 落定 Promise（未登记调用返回 undefined）。
 */
export function gatewaySettleOnResult(service, exec, result) {
  const pending = service.takePending(exec);
  if (pending === undefined) return undefined;
  const { binding, toolCallId, targets } = pending;
  const gatewayPayload = {
    session: binding.session,
    attemptId: binding.attemptId,
    toolCallId,
    fencingToken: binding.fencingToken,
  };
  const settle = (async () => {
    if (!result?.isError) {
      return service.domain.toolGateway({
        ...gatewayPayload,
        action: "complete",
        outcome: "succeeded",
        touchedTargets: targets,
      });
    }
    const code = result.error?.code;
    if (code === "ABORTED") {
      return service.domain.toolGateway({
        ...gatewayPayload,
        action: "mark_unknown",
        reason: "工具体已启动后取消；无法判断外部操作是否已完成（§10.2 场景 18 语义）",
      });
    }
    if (code === "ABORTED_BEFORE_DISPATCH") {
      return service.domain.toolGateway({
        ...gatewayPayload,
        action: "cancel",
        reason: "派发前取消，无外部效果（执行者取消）",
      });
    }
    return service.domain.toolGateway({
      ...gatewayPayload,
      action: "complete",
      outcome: "failed",
      error: result.error?.message ?? "tool failed",
      touchedTargets: targets,
    });
  })();
  settle.catch((error) => {
    service.pctx.logger.warn(
      `exploration-gateway: 工具调用 ${toolCallId} 落定失败：${error?.message ?? String(error)}`,
    );
  });
  return settle;
}
