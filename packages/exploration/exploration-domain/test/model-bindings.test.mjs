/**
 * T08 —— 角色模型绑定与持久 configuration_revision 测试（设计报告 §12.4 §14.5）。
 *
 * 覆盖：revision 持久递增（重启不丢——同 dataDir 重新 getStore 后仍延续）、
 * 角色隔离、providerKey 版本引用、配置更新解除旧凭据阻断（新 revision 新 key
 * 不继承阻断，旧行作历史观测保留）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

import { makeTempDir } from "./helpers.mjs";
import { createProject, getStore, closeStore } from "../lib/store/record-service.mjs";
import {
  getRoleModelBinding,
  listRoleModelBindings,
  setRoleModelBinding,
  providerKeyFor,
} from "../lib/store/model-bindings.mjs";
import { recordProviderFailure, providerInBackoff, readProviderHealth } from "../lib/store/provider-health.mjs";

async function setup(name) {
  const dataDir = makeTempDir(`sorne-t08-${name}-`);
  const pctx = { dataDir, logger: { info() {}, warn() {}, error() {} } };
  const created = await createProject(pctx, { actor: "t08", name });
  return { pctx, projectId: created.project.id, dataDir, cleanup() { rmSync(dataDir, { recursive: true, force: true }); } };
}

test("角色绑定 get/set：upsert revision 持久递增，provider_key 随 revision 推进", async () => {
  const env = await setup("revision");
  try {
    const none = await getRoleModelBinding(env.pctx, { projectId: env.projectId, role: "planner" });
    assert.equal(none.binding, null);

    const first = await setRoleModelBinding(env.pctx, {
      projectId: env.projectId,
      role: "planner",
      provider: "deepseek",
      model: "deepseek-chat",
      options: { baseUrl: "https://api.test/v1" },
    });
    assert.equal(first.binding.revision, 1);
    assert.equal(first.previous_revision, null);
    assert.equal(first.binding.provider_key, providerKeyFor({ projectId: env.projectId, role: "planner", provider: "deepseek", revision: 1 }));

    const second = await setRoleModelBinding(env.pctx, {
      projectId: env.projectId,
      role: "planner",
      provider: "deepseek",
      model: "deepseek-reasoner",
      options: { baseUrl: "https://api.test/v1" },
    });
    assert.equal(second.binding.revision, 2);
    assert.equal(second.binding.model, "deepseek-reasoner");
    assert.equal(second.previous_revision, 1);
    assert.notEqual(second.binding.provider_key, first.binding.provider_key);

    // 持久性：关闭并重开 store（模拟进程重启），revision 延续不归零。
    await closeStore(env.pctx);
    const reopened = await getRoleModelBinding(env.pctx, { projectId: env.projectId, role: "planner" });
    assert.equal(reopened.binding.revision, 2, "configuration_revision 持久化，重启不归零（契约二.7）");
    assert.equal(reopened.binding.model, "deepseek-reasoner");
  } finally {
    env.cleanup();
  }
});

test("角色隔离：五角色各自独立绑定，互不覆盖", async () => {
  const env = await setup("isolation");
  try {
    await setRoleModelBinding(env.pctx, { projectId: env.projectId, role: "planner", provider: "deepseek", model: "deepseek-chat" });
    await setRoleModelBinding(env.pctx, { projectId: env.projectId, role: "worker", provider: "deepseek", model: "deepseek-coder" });
    await setRoleModelBinding(env.pctx, { projectId: env.projectId, role: "reporter", provider: "deepseek", model: "deepseek-chat" });
    await setRoleModelBinding(env.pctx, { projectId: env.projectId, role: "main", provider: "deepseek", model: "deepseek-chat" });

    // 更新 planner 不影响 worker。
    await setRoleModelBinding(env.pctx, { projectId: env.projectId, role: "planner", provider: "deepseek", model: "deepseek-reasoner" });
    const worker = await getRoleModelBinding(env.pctx, { projectId: env.projectId, role: "worker" });
    assert.equal(worker.binding.model, "deepseek-coder");
    assert.equal(worker.binding.revision, 1);

    const { bindings } = await listRoleModelBindings(env.pctx, { projectId: env.projectId });
    assert.equal(bindings.length, 4);
    const keys = new Set(bindings.map((b) => b.provider_key));
    assert.equal(keys.size, 4, "四角色 provider_key 互不相同（版本引用按角色区分）");
  } finally {
    env.cleanup();
  }
});

test("解除旧凭据阻断：旧 key 失败退避后，配置更新推进 revision，新 key 无继承阻断，旧行作历史保留", async () => {
  const env = await setup("unblock");
  try {
    const first = await setRoleModelBinding(env.pctx, {
      projectId: env.projectId, role: "worker", provider: "deepseek", model: "deepseek-chat",
    });
    const oldKey = first.binding.provider_key;
    await recordProviderFailure(env.pctx, oldKey, "rate_limit");
    const backoff = await providerInBackoff(env.pctx, oldKey);
    assert.equal(backoff.in_backoff, true, "旧配置在退避窗内");

    const second = await setRoleModelBinding(env.pctx, {
      projectId: env.projectId, role: "worker", provider: "deepseek", model: "deepseek-chat-v2",
    });
    const newKey = second.binding.provider_key;
    assert.notEqual(newKey, oldKey);
    const fresh = await providerInBackoff(env.pctx, newKey);
    assert.equal(fresh.in_backoff, false, "新 revision 的新 providerKey 不继承旧凭据阻断（§14.5）");
    assert.equal(second.unblocked, true);

    // 旧行作为历史观测保留（§12.4：不能覆盖新配置健康，也不能抹掉旧观测）。
    const oldHealth = await readProviderHealth(env.pctx, oldKey);
    assert.equal(oldHealth.last_error_kind, "rate_limit");
    assert.equal(oldHealth.known, true);
  } finally {
    env.cleanup();
  }
});

test("非法角色 BAD_REQUEST；未知项目 INVALID_REFERENCE", async () => {
  const env = await setup("errors");
  try {
    await assert.rejects(
      () => setRoleModelBinding(env.pctx, { projectId: env.projectId, role: "admin", provider: "x", model: "y" }),
      (err) => { assert.equal(err.code, "BAD_REQUEST"); return true; },
    );
    await assert.rejects(
      () => setRoleModelBinding(env.pctx, { projectId: "PRJ-NOPE", role: "worker", provider: "x", model: "y" }),
      (err) => { assert.equal(err.code, "INVALID_REFERENCE"); return true; },
    );
  } finally {
    env.cleanup();
  }
});
