/**
 * Sorne 探索域 —— 过渡命令面入口（自 Sorne index.js 迁入并剥离 AI 半端）。
 *
 * 与 Sorne index.js（82 行）的差异（T05 第二段移植裁决，详见
 * port/docs/port-t05-notes.md）：
 *   1. 剥离 AI 半端接线：startAgentRuntime（lib/agents/*，9 个模块）与
 *      registerDshTools（lib/agents/dsh-bridge.mjs）不进本包模块图——它们属
 *      契约 §四 的「由原生运行替代 / T08 配置适配」对象，不属 db/命令面闭包；
 *   2. 数据目录一律构造参数注入：apply(ctx, { dataDir })，删除
 *      resolveDataDir()（SORNE_DATA_DIR 环境变量 / ~/.sorne 兜底）——
 *      对应第一段「不硬编码绝对路径」约束，宿主接入（T07/T09）时由
 *      dshHomePath 注入；缺参显式抛错，不做任何兜底落盘。
 *   3. 路由装载与 /sorne 前缀注册（loadRouteFiles + createDispatcher +
 *      ctx.webServer.register）逐字保留；本层（lib/http.mjs、lib/router.mjs、
 *      lib/stub.mjs、lib/routes/*、本入口的命令组合部分）是过渡命令适配层，
 *      后续被原生 API/IPC 适配层替代时只换这一层。
 *
 * 保留的既有职责（Sorne index.js 头注原文）：
 *   1. 在宿主 webServer 上注册 /sorne/* 前缀路由（kind: "prefix"）；
 *   2. 扫描 lib/routes/*.routes.mjs 装载全部模块挂载点；
 *   3. 统一实施信任边界（回环 + 变更请求同源 Origin，lib/http.mjs）与错误信封。
 */
import { mkdirSync } from "node:fs";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { createDispatcher, loadRouteFiles } from "./lib/router.mjs";

export const name = "sorne";
export const inject = ["webServer"];

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
const ROUTES_DIR = join(PLUGIN_DIR, "lib", "routes");

const pkg = JSON.parse(readFileSync(join(PLUGIN_DIR, "package.json"), "utf8"));

export function apply(ctx, { dataDir } = {}) {
  if (!dataDir || typeof dataDir !== "string") {
    throw new Error("exploration-domain: apply 需要显式注入 dataDir（数据目录一律构造参数注入，不做环境变量/家目录兜底）");
  }
  const logger = (ctx && ctx.logger) || {
    info: () => {},
    warn: () => {},
    error: () => {},
  };
  mkdirSync(dataDir, { recursive: true });
  const pctx = { logger, dataDir, pluginDir: PLUGIN_DIR, version: pkg.version };

  // 路由装载是异步动态 import；apply 保持同步（宿主契约），
  // 首个请求到来前完成（dispatcher 等待同一个 Promise）。
  const routesReady = loadRouteFiles(ROUTES_DIR);
  const dispatch = createDispatcher({ routes: routesReady });

  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: "prefix",
      path: "/sorne",
      handler: (req, res) => dispatch(pctx, req, res),
    });
    return () => {
      if (typeof dispose === "function") dispose();
    };
  }, "sorne: /sorne routes");
}

/** 无头测试用：暴露内部解析入口（不触碰真实数据目录）。 */
export const __test__ = { loadRouteFiles, createDispatcher, ROUTES_DIR };
