/**
 * exploration-runtime —— cordis 插件入口（T09 主段 + T07 主段）。
 *
 * 职责（契约第二章 2/5/8、第八章；报告 6.3 exploration-runtime）：
 *   1. 以注入的数据目录（config.dataDir 覆盖，默认 ctx.dshHomePath('exploration')）
 *      打开 exploration-domain 受控存储并作为 ctx 服务挂载（ctx.provide('exploration')）；
 *   2. 挂全局工具网关监听：`tools/pre-execute`（prepend，先于其他可扩展策略）+
 *      `tools/result`（落定），项目会话内所有工具调用（含 MCP 与 PTC 嵌套）先过
 *      业务网关（packages/core/tools/src/pipeline.ts:190-233 单一管道）；
 *   3. 角色工具注册不在本入口：四个角色插件（lib/roles/*.mjs，经 agentPreset 的
 *      plugins 行挂载）在各自预设作用域内注册角色目录工具与提示（T07 主段）。
 *
 * 角色预设由 bundle patch 的四行 '@deepseek-ai/dsh-agent-preset' 声明（id
 * exploration-planner/orchestrator/worker/verifier；plugins 各指向本包 role-* 子路径）。
 * 角色会话不带会话头 origin（session 层仅接受 'subagent'/undefined，
 * core/session/src/index.ts:126-127）——角色身份由 agentPreset 头字段承载；
 * ROLE_ORIGINS 是业务记录侧运行标识常量（lib/role-catalog.mjs）。
 *
 * 注入契约：inject ['tools', 'dshHomePath']——工具注册面（@deepseek-ai/dsh-tools）
 * 与数据目录注入（app-boot ctx.provide('dshHomePath')，boot/app-boot/src/index.ts:1223）。
 * 数据目录一律显式注入；缺 dshHomePath 时显式抛错，不做环境变量/家目录兜底
 * （与 T05 移植裁决一致，port/docs/port-t05-notes.md §4.1）。
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

import { createRuntime, defaultDataDir } from "./runtime.mjs";
import { gatewayPreExecute, gatewaySettleOnResult } from "./gateway.mjs";
import { NativeAgentAdapter } from "./adapter/native-agent-adapter.mjs";
import { createScheduler } from "./scheduler.mjs";
import { createProjectApi } from "./api.mjs";
import { createDriver } from "./driver.mjs";
import {
  buildTestConnectionRequest,
  createOpenAiCompatibleAdapter,
  parseExplorationProvider,
} from "./llm/openai-compatible.mjs";
import { getRoleModelBinding } from "@deepseek-ai/exploration-domain/lib/store/model-bindings.mjs";
import { resolveModelSetting } from "@deepseek-ai/exploration-domain/lib/store/model-settings.mjs";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { registerExplorationHttp } from "./http.mjs";

export const name = "exploration-runtime";
export const inject = ["tools", "dshHomePath"];

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(PLUGIN_DIR, "..", "package.json"), "utf8"));

/** 解析数据目录：config.dataDir 覆盖 > ctx.dshHomePath('exploration')；无兜底。 */
function resolveDataDir(ctx, config) {
  if (config?.dataDir !== undefined) {
    if (typeof config.dataDir !== "string" || !config.dataDir.trim()) {
      throw new Error("exploration-runtime: config.dataDir 必须是非空字符串");
    }
    return config.dataDir;
  }
  return defaultDataDir(ctx.dshHomePath);
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx - 宿主上下文。
 * @param {{ dataDir?: string, coverageGapCooldownMs?: number }} [config] - 数据目录与覆盖缺口冷却配置。
 */
export function apply(ctx, config = {}) {
  const dataDir = resolveDataDir(ctx, config);
  const service = createRuntime({
    logger: ctx.logger,
    dataDir,
    pluginDir: PLUGIN_DIR,
    version: pkg.version,
  });

  // 服务挂载（ctx.exploration）；provide 返回 disposer，随宿主 effect 收敛。
  const disposeProvide = ctx.provide("exploration", service);

  // NativeAgentAdapter（T10；报告 6.2 四方法真实对应物）挂到运行时服务：
  // ctx.exploration.adapter.start/inspect/cancel/events。
  service.adapter = new NativeAgentAdapter({ ctx, service, roles: config.roles });

  // 用户自配的 OpenAI 兼容通道：按「项目 × 角色」解析连接，密钥经 dsh credentials
  // 解析（业务库只存引用）。未配置时不回落到任何内置模型。
  const credentials = () => ctx.get("credentials", false);
  const resolveConnection = async (providerKey) => {
    const parsed = parseExplorationProvider(providerKey);
    if (!parsed) {
      const error = new Error(`未知 provider：${providerKey}`);
      error.code = "config_error";
      throw error;
    }
    // 连接解析：项目级绑定（若已设 base_url）→ 产品级角色覆盖 → 默认通道。
    const { binding } = await getRoleModelBinding(service.pctx, {
      projectId: parsed.projectId,
      role: parsed.role,
    });
    let baseUrl = binding?.base_url ?? null;
    let apiKeyRef = binding?.api_key_ref ?? null;
    let label = binding?.provider_label ?? null;
    let apiType = binding?.api_type ?? null;
    if (!baseUrl) {
      const resolvedSetting = await resolveModelSetting(service.pctx, { role: parsed.role });
      if (resolvedSetting) {
        baseUrl = resolvedSetting.setting.base_url;
        apiKeyRef = apiKeyRef ?? resolvedSetting.setting.api_key_ref;
        label = label ?? resolvedSetting.setting.provider_label;
        apiType = apiType ?? resolvedSetting.setting.api_type;
      }
    }
    if (!baseUrl) {
      const error = new Error(`角色 ${parsed.role} 未配置 Base URL`);
      error.code = "config_error";
      throw error;
    }
    let apiKey = "";
    if (apiKeyRef) {
      const provider = credentials();
      if (provider !== false) {
        const resolved = await provider.resolve(credentialRef(apiKeyRef));
        apiKey = resolved?.value ?? "";
      }
    }
    if (apiKey === "") {
      const error = new Error(`角色 ${parsed.role} 未配置可用的 API Key`);
      error.code = "auth_error";
      throw error;
    }
    return { baseUrl, apiKey, apiType: apiType ?? "openai_chat", label: label ?? undefined };
  };
  const llmAdapter = createOpenAiCompatibleAdapter({ resolveConnection });
  service.llmAdapter = llmAdapter;
  /** 凭据服务（缺失时返回 false，由设置面给出明确提示）。 */
  service.credentials = () => ctx.get("credentials", false);

  /** 角色有效模型名（产品级设置）；供适配器在项目无绑定时使用。 */
  service.resolveRoleModel = async (role) => {
    const resolved = await resolveModelSetting(service.pctx, { role });
    if (resolved?.setting?.model) return resolved.setting.model;
    if (role === "verifier") {
      const fallback = await resolveModelSetting(service.pctx, { role: "worker" });
      return fallback?.setting?.model ?? null;
    }
    return null;
  };
  /**
   * 真实物理模型通道标识（base_url + model）：供跨项目共享 AIMD 并发池与 429 退避。
   * 未配置时返回 null，由驱动回退到项目/角色维度键。
   */
  service.resolveEndpointKey = async (projectId, role) => {
    try {
      const { binding } = await getRoleModelBinding(service.pctx, { projectId, role });
      let baseUrl = binding?.base_url ?? null;
      let model = binding?.model ?? null;
      if (!baseUrl || !model) {
        const resolved = await resolveModelSetting(service.pctx, { role });
        baseUrl = baseUrl ?? resolved?.setting?.base_url ?? null;
        model = model ?? resolved?.setting?.model ?? null;
      }
      if (!baseUrl && !model) return null;
      return `endpoint:${String(baseUrl ?? "").replace(/\/+$/, "")}|${String(model ?? "")}`;
    } catch {
      return null;
    }
  };
  /**
   * 连接测试：按设置发一次最小 chat/completions（非流式，1 token），返回明确错误码。
   * 不返回密钥；测试失败不落库、不影响已保存配置。
   */
  service.testModelConnection = async (role) => {
    const resolved = await resolveModelSetting(service.pctx, { role });
    const setting = resolved?.setting;
    if (!setting?.base_url) {
      return { ok: false, code: "config_error", message: "未配置 Base URL（先保存模型设置）" };
    }
    let apiKey = "";
    if (setting.api_key_ref) {
      const provider = service.credentials();
      if (provider !== false) {
        const value = await provider.resolve(credentialRef(setting.api_key_ref));
        apiKey = value?.value ?? "";
      }
    }
    if (!apiKey) return { ok: false, code: "auth_error", message: "未配置可用的 API Key" };
    const started = Date.now();
    try {
      const req = buildTestConnectionRequest({
        baseUrl: setting.base_url,
        apiKey,
        model: setting.model,
        apiType: setting.api_type,
      });
      const response = await fetch(req.url, {
        method: "POST",
        headers: req.headers,
        body: JSON.stringify(req.body),
        signal: AbortSignal.timeout(10_000),
      });
      const latencyMs = Date.now() - started;
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        return {
          ok: false,
          code: response.status === 401 || response.status === 403 ? "auth_error" : "provider_error",
          status: response.status,
          latency_ms: latencyMs,
          message: detail.slice(0, 300) || `provider ${response.status}`,
        };
      }
      return {
        ok: true,
        status: response.status,
        latency_ms: latencyMs,
        model: setting.model,
        api_type: setting.api_type ?? "openai_chat",
        label: setting.provider_label ?? null,
      };
    } catch (error) {
      return {
        ok: false,
        code: "provider_error",
        latency_ms: Date.now() - started,
        message: String(error?.message ?? error).slice(0, 300),
      };
    }
  };
  /**
   * 宿主是否已为该 provider 注册适配器。有则沿用宿主通道（测试桩、内置适配器），
   * 只有宿主没有时才启用产品自带的 OpenAI 兼容通道——否则桩适配器永远轮不到。
   */
  service.hostProviderRegistered = (provider) => {
    if (typeof provider !== "string" || provider === "") return false;
    const llm = ctx.get("llm", false);
    if (llm === false || typeof llm.listProviders !== "function") return false;
    try {
      return llm.listProviders().some((info) => info?.id === provider);
    } catch {
      return false;
    }
  };
  let llmRegistration = null;
  const llmRoutes = new Set();
  service.ensureLlmProvider = (providerKey) => {
    if (llmRoutes.has(providerKey)) return;
    // ctx.llm 是受 inject 守卫的属性；本插件未声明 llm 依赖，必须走可选访问，
    // 否则这里会抛 "cannot get property llm without inject"，provider 永远注册不上
    // （实测症状：会话日志 NO_ADAPTER）。
    const llm = ctx.get("llm", false);
    service.llmDiagnostics = { routes: [...llmRoutes], llmAvailable: llm !== false };
    if (llm === false) {
      const error = new Error("宿主 llm 服务不可用");
      error.code = "config_error";
      throw error;
    }
    llmRoutes.add(providerKey);
    try {
      if (llmRegistration === null) {
        llmRegistration = llm.registerAdapter([...llmRoutes], llmAdapter);
      } else {
        llmRegistration.replace([...llmRoutes]);
      }
      service.llmDiagnostics = { routes: [...llmRoutes], registered: true };
    } catch (error) {
      llmRoutes.delete(providerKey);
      service.llmDiagnostics = { routes: [...llmRoutes], registered: false, error: error?.code ?? String(error?.message ?? error) };
      throw error;
    }
  };

  // 主群 API 面（T23/T24）：传输无关；宿主可映射到 HTTP/IPC。
  service.api = createProjectApi({ service, adapter: service.adapter });

  // 同源 HTTP 适配（存在 webServer 时）：/api/exploration/*
  ctx.inject(["webServer"], (webCtx) => {
    const dispose = registerExplorationHttp(webCtx, { service, api: service.api, ctx });
    webCtx.effect(() => dispose, "exploration-runtime: /api/exploration");
  });

  // 模型侧驱动（P3）：把认领的待办变成角色原生运行；由调度器或宿主显式调用。
  service.createDriver = (options = {}) => createDriver({ service, adapter: service.adapter, ctx, ...options });

  // 确定性调度器（T14）：不自动启动——由组合或宿主显式 start()，
  // 避免测试与无头场景被动起定时器；模型侧调度拿到待办后再派发角色 run。
  service.createScheduler = (options = {}) => createScheduler({ service, ...options });

  // 自动运转（产品默认）：调度器 + 驱动器。没有配置模型时驱动器只把待办放回并退避，
  // 配置模型后同一循环即自动派发（报告 §12.5「无需新消息即可恢复」）。
  if (config.autoRun === true) {
    const ownerId = `exploration-${process.pid}`;
    const driver = createDriver({ service, adapter: service.adapter, ctx });
    const scheduler = createScheduler({
      service,
      ownerId,
      tickMs: Number(config.schedulerTickMs) || 5_000,
      coverageGapCooldownMs: Number(config.coverageGapCooldownMs) || 21_600_000,
      driver,
      // 常驻协程：planner 与 worker 各跑各的循环，慢角色不阻塞其他角色
      // （对齐 ARTEX engine.go:763-767）。schedulerDriverMode="tick" 可回退。
      driverMode: config.schedulerDriverMode === "tick" ? "tick" : "loops",
    });
    service.scheduler = scheduler;
    ctx.effect(() => () => { void scheduler.stop(); }, "exploration-runtime: auto scheduler");
    scheduler.start();
  }

  // 打开存储：迁移在首个句柄内应用（exploration-domain lib/db.mjs openDatabase）。
  // apply 保持同步（宿主契约，同 exploration-domain index.mjs）；句柄 promise 由
  // 网关与业务工具 await（同一缓存 promise），此处仅记录打开结果。
  service.ready.then(
    (store) => service.pctx.logger.info?.(`exploration-runtime: 存储已打开（schema_version=${store.schemaVersion}，${store.path}）`),
    (error) => service.pctx.logger.error?.(`exploration-runtime: 存储打开失败：${error?.message ?? String(error)}`),
  );
  // 角色提示词播种（ARTEX agent_prompts 同构）：首个存储句柄就绪后，把内置默认
  // 幂等播种为 version 1，并加载当前生效正文到缓存（UI 修改无需重启）。
  service.ready.then(
    () => service.ensureRolePromptsSeeded(),
    () => {},
  ).catch((error) => {
    service.pctx.logger.error?.(`exploration-runtime: 提示词播种失败：${error?.message ?? String(error)}`);
  });

  // 生命周期：存储关闭 + 网关监听统一收敛为宿主 effect disposer。
  ctx.effect(() => {
    const offPreExecute = ctx.on(
      "tools/pre-execute",
      (exec, next) => gatewayPreExecute(service, exec, next),
      { prepend: true },
    );
    const offResult = ctx.on("tools/result", (exec, result) => {
      gatewaySettleOnResult(service, exec, result);
    });
    return () => {
      offPreExecute();
      offResult();
      disposeProvide();
      service.close().catch((error) => {
        service.pctx.logger.warn?.(`exploration-runtime: 存储关闭失败：${error?.message ?? String(error)}`);
      });
    };
  }, "exploration-runtime: gateway + store lifecycle");
}
