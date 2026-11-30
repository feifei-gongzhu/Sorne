/**
 * 真实组合启动测试（T07 主段）——按 apps/cli/src/profile-boot.ts 的程序化路径：
 * `boot()`（packages/boot/app-boot/src/index.ts:1200-1266，runProfile 于
 * profile-boot.ts:329 调用的同一函数）以 test/profile/cordis.patch.yml 为 root
 * config 挂载真实 Loader 组合（非 mock ctx、非绕过组合）。
 *
 * 断言：插件行已加载、ctx.exploration 服务可用（存储打开、迁移 0001–0014 应用）、
 * 四个 agentPreset 注册且其 plugins 行（本包 role-* 子路径）在各自预设作用域生效、
 * 角色工具经作用域链对预设 scope 可见、网络工具收紧已记录。
 *
 * 隔离：DSH_HOME 指向测试临时目录（boot 自身 provide 的 dshHomePath 由 prepare
 * 覆盖为同一 tmp），不触碰真实 ~/.dsh；结束 dispose 整棵组合。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { boot } from "@deepseek-ai/dsh-app-boot";
import { listMigrations } from "@deepseek-ai/exploration-domain/lib/db.mjs";

import { makeTempDir, removeTempDir } from "./helpers.mjs";

const PROFILE_CONFIG = fileURLToPath(new URL("./profile/cordis.patch.yml", import.meta.url));

const PRESET_IDS = [
  "exploration-main",
  "exploration-goals",
  "exploration-planner",
  "exploration-worker",
  "exploration-reporter",
  "exploration-verifier",
];

/** 期望的每角色工具目录（Sorne 角色文件已接线集合，见 lib/roles/entries.mjs roles）。 */
const EXPECTED_ROLE_TOOLS = {
  planner: [
    "read_record", "read_open", "read_children", "read_search", "read_follow", "read_parent",
    "read_evidence_slice", "bookmark_save", "bookmark_read", "read_changes",
    "read_asset_tree", "read_asset",
    "submit_plan", "propose_endpoint_template",
    "get_branch_summary", "list_pending_refreshes", "begin_summary_refresh", "publish_summary_refresh",
    "submit_decision", "shelve_branch", "resume_branch", "list_shelved", "read_steering",
    "save_credential", "list_credentials", "mark_credential_status",
  ],
  main: [
    "read_record", "read_open", "read_children", "read_search", "read_follow", "read_parent",
    "read_evidence_slice", "bookmark_save", "bookmark_read",
    "read_asset_tree", "read_asset", "read_changes", "read_blob",
    "submit_decision", "shelve_branch", "resume_branch", "list_shelved",
    "check_wake_conditions", "save_checkpoint", "recover_context",
    "add_hint", "add_intent", "set_goals", "set_constraints", "read_steering",
    "save_credential", "list_credentials", "mark_credential_status",
  ],
  goals: [
    "read_record", "read_open", "read_children", "read_search", "read_follow", "read_parent",
    "read_evidence_slice", "bookmark_save", "bookmark_read", "read_asset_tree", "read_asset",
    "set_goals", "set_constraints", "read_steering", "list_credentials",
  ],
  worker: [
    "read_record", "read_open", "read_children", "read_search", "read_follow", "read_parent",
    "read_evidence_slice", "bookmark_save", "bookmark_read", "read_blob",
    "read_asset_tree", "read_asset",
    "submit_findings", "propose_endpoint_template", "save_check_record",
    "save_extraction_batch", "report_progress", "http_request", "http_batch_probe", "read_steering",
    "save_credential", "list_credentials", "mark_credential_status",
  ],
  reporter: [
    "read_record", "read_open", "read_children", "read_search", "read_follow", "read_parent",
    "read_evidence_slice", "bookmark_save", "bookmark_read",
    "read_asset_tree", "read_asset",
    "submit_report", "list_credentials",
  ],
  verifier: [
    "read_record", "read_open", "read_children", "read_search", "read_follow", "read_parent",
    "read_evidence_slice", "bookmark_save", "bookmark_read", "read_blob",
    "read_asset_tree", "read_asset",
    "http_request", "http_batch_probe", "list_credentials", "mark_credential_status", "submit_verification_result",
  ],
};

/** 迁移链最新版本（取自域层迁移目录，新增迁移无需改测试）。 */
const LATEST_SCHEMA_VERSION = (await listMigrations()).at(-1).version;

test("真实组合启动：插件行加载、服务可用、四角色预设挂载且角色工具可见", async (t) => {
  const home = makeTempDir("exploration-composition-home-");
  t.after(() => removeTempDir(home));
  process.env.DSH_HOME = home;

  const ctx = await boot("exploration-composition-test", PROFILE_CONFIG, [], (hostCtx) => {
    // runProfile 在 prepare 里 provide profileContext（profile-boot.ts:323-339）；
    // 本组合无读取方，提供同形状值保持路径一致。
    hostCtx.provide("profileContext", {
      name: "exploration-composition-test",
      dir: join(home, "profiles", "exploration-composition-test"),
      home,
      cwd: process.cwd(),
    });
  });

  try {
    // 组合落定：Loader 在树内（auditStartupEntries 已通过——必需行未失败）。
    assert.notEqual(ctx.get("loader"), undefined);

    // exploration-runtime 行已加载：服务在 ctx 上可用，存储打开（默认 <dshHomePath>/exploration）。
    const service = ctx.exploration;
    assert.notEqual(service, undefined);
    assert.equal(service.kind, "exploration-runtime");
    assert.equal(service.dataDir, join(home, "exploration"));
    const store = await service.ready;
    assert.equal(store.schemaVersion, LATEST_SCHEMA_VERSION);
    assert.equal(store.path, join(home, "exploration", "state", "sorne.sqlite"));

    // 五个 agentPreset 已注册且 plugins 行（role-* 子路径）激活。
    const presets = ctx.get("agentPresets");
    assert.notEqual(presets, undefined);
    const listed = (await presets.list()).map((preset) => preset.id);
    for (const id of PRESET_IDS) assert.ok(listed.includes(id), `preset ${id} in roster: ${JSON.stringify(listed)}`);
    const inventory = await presets.compositionInventory();
    for (const id of PRESET_IDS) {
      const row = inventory.find((entry) => entry.id === id);
      assert.notEqual(row, undefined, `preset ${id} in inventory`);
      assert.equal(row.broken, undefined, `preset ${id} activation diagnostic: ${JSON.stringify(row?.broken)}`);
      const names = row.rows.map((entry) => entry.moduleName);
      assert.deepEqual(names, [`@deepseek-ai/exploration-runtime/role-${id.replace("exploration-", "")}`]);
      assert.equal(row.rows[0].enabled, true);
    }

    // 角色插件在预设作用域生效：四角色挂载观测 + 网络工具收紧记录。
    const mounted = service.mountedRoles();
    assert.deepEqual(Object.keys(mounted).sort(), PRESET_IDS.map((id) => id.replace("exploration-", "")).sort());
    for (const role of Object.keys(EXPECTED_ROLE_TOOLS)) {
      assert.equal(mounted[role].networkRestricted, true, `role ${role} network restricted`);
    }

    // 角色工具经作用域链对预设 scope 可见（tools.definitions(scope) 走真实
    // ScopedLayers 链：tools/index.ts:199-232）。
    for (const [role, expected] of Object.entries(EXPECTED_ROLE_TOOLS)) {
      const scope = await presets.acquireScope(`exploration-${role}`);
      try {
        const names = ctx.tools.definitions(scope.key).map((definition) => definition.name).sort();
        assert.deepEqual(names, [...expected].sort(), `role ${role} tool catalog`);
      } finally {
        await scope[Symbol.asyncDispose]();
      }
    }
  } finally {
    await ctx.fiber.dispose();
  }
  // dispose 收敛：存储句柄关闭（service.close 经 effect disposer 调用）。
  await new Promise((resolve) => setTimeout(resolve, 50));
});
