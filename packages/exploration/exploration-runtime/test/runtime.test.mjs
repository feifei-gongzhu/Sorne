/**
 * 运行时服务与插件入口测试（T09 主段）—— 真实 cordis Context + 桩 tools 服务；
 * 数据目录覆盖/默认/缺参、业务工具注册与 when 门、网络工具 restrict 助手。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";

import { Context } from "@deepseek-ai/cordis";

import { listMigrations } from "@deepseek-ai/exploration-domain/lib/db.mjs";

import { apply } from "../lib/index.mjs";
import { createRuntime, defaultDataDir, DEFAULT_DATA_DIR_SEGMENT } from "../lib/runtime.mjs";
import { businessToolDefinition, registerBusinessTools } from "../lib/business-tools.mjs";
import { ROLE_ORIGINS } from "../lib/role-catalog.mjs";
import { makeTempDir, removeTempDir, QUIET } from "./helpers.mjs";

/** 迁移链最新版本（取自域层迁移目录，新增迁移无需改测试）。 */
const LATEST_SCHEMA_VERSION = (await listMigrations()).at(-1).version;

/** 桩 tools 服务：登记注册调用。 */
function stubTools() {
  const registered = [];
  return {
    registered,
    register(definition, options = {}) {
      registered.push({ definition, options });
      return () => {
        const i = registered.findIndex((r) => r.definition === definition);
        if (i >= 0) registered.splice(i, 1);
      };
    },
  };
}

test("apply：config.dataDir 覆盖默认；服务挂到 ctx.exploration（工具注册已移至角色插件）", async (t) => {
  const base = makeTempDir();
  t.after(() => removeTempDir(base));
  const dataDir = join(base, "custom-data");

  const ctx = new Context();
  ctx.provide("dshHomePath", (seg) => join(base, seg));
  const tools = stubTools();
  ctx.provide("tools", tools);

  apply(ctx, { dataDir });

  const service = ctx.exploration;
  assert.notEqual(service, undefined);
  assert.equal(service.dataDir, dataDir);
  assert.equal(service.kind, "exploration-runtime");

  const store = await service.ready;
  assert.equal(store.path, join(dataDir, "state", "sorne.sqlite"));
  assert.equal(store.schemaVersion, LATEST_SCHEMA_VERSION); // 迁移链 0001–0014 在打开时应用（lib/db.mjs）

  // T07 起业务工具注册移到角色插件（agentPreset plugins 行），主入口只挂网关与服务。
  assert.deepEqual(tools.registered.map((r) => r.definition.name), []);

  // when 门逻辑经 registerBusinessTools 直测（角色插件同一入口）。
  const dispose = registerBusinessTools({ tools }, service);
  const byName = Object.fromEntries(tools.registered.map((r) => [r.definition.name, r]));
  assert.ok(tools.registered.length >= service.catalog.wiredEntries.length);
  // when：未绑定 Agent 不可见
  assert.equal(byName.read_record.options.when({ agent: {} }), false);
  // when：绑定 project 模式可见 read_record，不可见 requiresAttempt 的 report_progress
  const agent = {};
  service.bind(agent, { projectId: "PRJ-x", actor: "a1", role: "worker" });
  assert.equal(byName.read_record.options.when({ agent }), true);
  assert.equal(byName.report_progress.options.when({ agent }), false);
  // when：绑定 attempt 模式两者可见
  service.setAttempt(agent, { attemptId: "ATT-0001", fencingToken: 3 });
  assert.equal(byName.report_progress.options.when({ agent }), true);

  // 工具体：未绑定执行被拒（when 之外的双保险）
  const def = byName.read_record.definition;
  await assert.rejects(
    () => def.execute({ id: "O-1" }, { agent: {} }),
    /项目会话/,
  );
  dispose();

  await service.close();
});

test("apply：默认数据目录 = <dshHomePath>/exploration（可被 config.dataDir 覆盖）", (t) => {
  const base = makeTempDir();
  t.after(() => removeTempDir(base));
  assert.equal(defaultDataDir((seg) => join(base, seg)), join(base, DEFAULT_DATA_DIR_SEGMENT));
  assert.equal(DEFAULT_DATA_DIR_SEGMENT, "exploration");

  const ctx = new Context();
  ctx.provide("dshHomePath", (seg) => join(base, seg));
  ctx.provide("tools", stubTools());
  apply(ctx);
  assert.equal(ctx.exploration.dataDir, join(base, "exploration"));
  return ctx.exploration.close();
});

test("apply：缺 dshHomePath 注入时显式抛错（不做环境变量/家目录兜底）", () => {
  const ctx = new Context();
  ctx.provide("tools", stubTools());
  assert.throws(() => apply(ctx), /dshHomePath/);
});

test("apply：config.dataDir 非法值显式抛错", () => {
  const ctx = new Context();
  ctx.provide("dshHomePath", (seg) => seg);
  ctx.provide("tools", stubTools());
  assert.throws(() => apply(ctx, { dataDir: "" }), /dataDir/);
  assert.throws(() => apply(ctx, { dataDir: 42 }), /dataDir/);
});

test("restrictNetworkTools：不再收紧网络工具（用户要求完全放开联网查阅）", async (t) => {
  const dir = makeTempDir();
  t.after(() => removeTempDir(dir));
  const service = createRuntime({ logger: QUIET, dataDir: dir });
  const calls = [];
  const agentCtx = {
    tools: {
      definitions: () => [{ name: "web_fetch" }, { name: "web_search" }, { name: "bash" }],
      restrict: (filter) => { calls.push(filter); return () => {}; },
    },
  };
  // 放行后不施加任何 deny；方法保留以便将来策略变化。
  assert.equal(service.restrictNetworkTools(agentCtx), undefined);
  assert.deepEqual(calls, [], "不得对网络工具调用 restrict");
  assert.equal(service.restrictNetworkTools({}), undefined, "无 tools 上下文也不报错");
  await service.close();
});

test("bind/unbind/setAttempt：会话签发以程序为准，角色校验与撤销", async (t) => {
  const dir = makeTempDir();
  t.after(() => removeTempDir(dir));
  const service = createRuntime({ logger: QUIET, dataDir: dir });
  const agent = {};
  const binding = service.bind(agent, { projectId: "PRJ-1", actor: "w1", role: "worker", attemptId: "ATT-0001", fencingToken: 7 });
  assert.equal(binding.mode, "attempt");
  assert.equal(binding.session.project_id, "PRJ-1");
  assert.equal(binding.session.actor, "w1");
  assert.equal(binding.session.role, "worker");
  assert.equal(service.bindingOf(agent).fencingToken, 7);
  assert.equal(service.bindingOf({}), undefined);

  service.setAttempt(agent, { attemptId: null, fencingToken: null });
  assert.equal(service.bindingOf(agent).mode, "project");
  assert.equal(service.unbind(agent), true);
  assert.equal(service.bindingOf(agent), undefined);
  assert.equal(service.unbind(agent), false);

  assert.throws(() => service.bind({}, { projectId: "PRJ-1", actor: "w1", role: "nope" }), /未知角色/);
  assert.throws(() => service.bind({}, { projectId: "", actor: "w1", role: "worker" }), /projectId/);
  assert.throws(() => service.setAttempt({}, { attemptId: "A", fencingToken: 1 }), /绑定/);
  assert.throws(() => createRuntime({ logger: QUIET, dataDir: "" }), /dataDir/);
  await service.close();
});

test("角色目录与 origin：六角色清单、自定义 origin 值（避开 'subagent'）", () => {
  assert.deepEqual(Object.keys(ROLE_ORIGINS).sort(), ["goals", "main", "planner", "reporter", "verifier", "worker"]);
  for (const origin of Object.values(ROLE_ORIGINS)) {
    assert.ok(origin.startsWith("exploration-"), origin);
    assert.notEqual(origin, "subagent");
  }
});

test("businessToolDefinition/registerBusinessTools：目录条目 → ToolDefinition（output 声明 + 执行透传）", async (t) => {
  const dir = makeTempDir();
  t.after(() => removeTempDir(dir));
  const service = createRuntime({ logger: QUIET, dataDir: dir });
  const agent = {};
  service.bind(agent, { projectId: "PRJ-1", actor: "w1", role: "worker", attemptId: "ATT-0001", fencingToken: 1 });

  const entry = service.catalog.wiredEntries.find((e) => e.name === "read_record");
  assert.notEqual(entry, undefined);
  const def = businessToolDefinition(entry, service);
  assert.equal(def.name, "read_record");
  assert.notEqual(def.output, undefined);
  assert.equal(typeof def.output.render, "function");
  assert.deepEqual(def.output.render({}, { ok: true }), [{ type: "text", text: JSON.stringify({ ok: true }, null, 2) }]);

  // 工具执行 → 领域 getRecord 透传（记录不存在时领域错误原样冒泡）
  await assert.rejects(() => def.execute({ id: "NOPE-1" }, { agent, token: Symbol("x") }));

  // registerBusinessTools 逐条注册并返回注销
  const tools = stubTools();
  const dispose = registerBusinessTools({ tools }, service);
  assert.equal(tools.registered.length, service.catalog.wiredEntries.length);
  dispose();
  assert.equal(tools.registered.length, 0);
  await service.close();
});
