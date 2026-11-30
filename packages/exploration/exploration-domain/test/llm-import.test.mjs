/**
 * T08 —— llm.json 导入器脱敏测试（设计报告 §14.5：只读取所需字段，写入原生
 * 安全存储后返回脱敏结果；输出与落库均不得含密钥明文）。
 *
 * 原生安全存储以注入 sink 模拟（捕获收到的明文供断言，模拟其“只进不出”）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { makeTempDir } from "./helpers.mjs";
import { createProject, getStore } from "../lib/store/record-service.mjs";
import { importLlmJson } from "../lib/store/llm-import.mjs";
import { listRoleModelBindings } from "../lib/store/model-bindings.mjs";

const SECRET = "sk-test-secret-abcdef-123456";

async function setup(name, llmConfig) {
  const dataDir = makeTempDir(`sorne-t08-import-${name}-`);
  const pctx = { dataDir, logger: { info() {}, warn() {}, error() {} } };
  const created = await createProject(pctx, { actor: "t08", name });
  const projectId = created.project.id;
  if (llmConfig !== undefined) {
    await writeFile(join(dataDir, "llm.json"), JSON.stringify(llmConfig), "utf8");
  }
  return { pctx, projectId, store: await getStore(pctx), cleanup() { rmSync(dataDir, { recursive: true, force: true }); } };
}

function sinkCapturing() {
  const received = [];
  return {
    received,
    write: async ({ apiKey }) => {
      received.push(apiKey);
      return "cred:llm-json:test-handle";
    },
  };
}

const BASE_CONFIG = {
  provider: "deepseek",
  baseUrl: "https://api.test/v1",
  model: "deepseek-flash",
  apiKey: SECRET,
  per_role: { reporter: { model: "deepseek-verify" } },
};

test("llm.json 导入：六角色绑定落库、per_role 覆盖 reporter、options 只含非密钥字段", async () => {
  const env = await setup("basic", BASE_CONFIG);
  try {
    const sink = sinkCapturing();
    const result = await importLlmJson(env.pctx, { projectId: env.projectId, writeCredential: sink.write });
    assert.equal(result.imported, true);
    assert.equal(result.bindings.length, 6);
    const byRole = Object.fromEntries(result.bindings.map((b) => [b.role, b]));
    assert.equal(byRole.worker.model, "deepseek-flash");
    assert.equal(byRole.verifier.model, "deepseek-flash");
    assert.equal(byRole.reporter.model, "deepseek-verify", "per_role 覆盖生效（同 model.mjs resolveEffectiveConfig 优先级）");
    assert.deepEqual(byRole.worker.options, { baseUrl: "https://api.test/v1" });
    assert.equal(result.credential_ref, "cred:llm-json:test-handle");
    assert.equal(result.redacted_source.has_api_key, true);
    assert.deepEqual(result.redacted_source.per_role_roles, ["reporter"]);
  } finally {
    env.cleanup();
  }
});

test("脱敏：返回值与落库行均不含 apiKey 明文；sink 恰好收到一次明文；指纹为 SHA-256 前 12 位", async () => {
  const env = await setup("redaction", BASE_CONFIG);
  try {
    const sink = sinkCapturing();
    const result = await importLlmJson(env.pctx, { projectId: env.projectId, writeCredential: sink.write });

    assert.deepEqual(sink.received, [SECRET], "明文唯一去处是注入的原生 sink");
    assert.equal(result.api_key_fingerprint, createHash("sha256").update(SECRET, "utf8").digest("hex").slice(0, 12));
    assert.equal(JSON.stringify(result).includes(SECRET), false, "返回值不得含密钥明文");

    // 落库行全量扫描：role_model_bindings（本段唯一落库面）不含明文。
    const { bindings } = await listRoleModelBindings(env.pctx, { projectId: env.projectId });
    assert.equal(bindings.length, 6);
    assert.equal(JSON.stringify(bindings).includes(SECRET), false, "落库记录不得含密钥明文");
    const rawRows = env.store.db.prepare("SELECT * FROM role_model_bindings").all();
    assert.equal(JSON.stringify(rawRows).includes(SECRET), false);
  } finally {
    env.cleanup();
  }
});

test("重复导入：revision 逐次递增且 provider_key 更新（configuration_revision 随导入推进）", async () => {
  const env = await setup("repeat", BASE_CONFIG);
  try {
    const sink = sinkCapturing();
    const first = await importLlmJson(env.pctx, { projectId: env.projectId, writeCredential: sink.write });
    const second = await importLlmJson(env.pctx, { projectId: env.projectId, writeCredential: sink.write });
    const workerFirst = first.bindings.find((b) => b.role === "worker");
    const workerSecond = second.bindings.find((b) => b.role === "worker");
    assert.equal(workerFirst.revision, 1);
    assert.equal(workerSecond.revision, 2);
    assert.notEqual(workerSecond.provider_key, workerFirst.provider_key);
  } finally {
    env.cleanup();
  }
});

test("含 apiKey 未注入 sink → PRECONDITION_INVALID 且零落库；无 apiKey → 无需 sink 导入成功", async () => {
  const withKey = await setup("nosink", BASE_CONFIG);
  try {
    await assert.rejects(
      () => importLlmJson(withKey.pctx, { projectId: withKey.projectId }),
      (err) => { assert.equal(err.code, "PRECONDITION_INVALID"); return true; },
    );
    const rows = withKey.store.db.prepare("SELECT COUNT(*) AS c FROM role_model_bindings").get();
    assert.equal(rows.c, 0, "拒绝导入时不做任何落库");
  } finally {
    withKey.cleanup();
  }

  const noKey = await setup("nokey", {
    provider: "deepseek", baseUrl: "https://api.test/v1", model: "deepseek-flash",
  });
  try {
    const result = await importLlmJson(noKey.pctx, { projectId: noKey.projectId });
    assert.equal(result.imported, true);
    assert.equal(result.credential_ref, null);
    assert.equal(result.api_key_fingerprint, null);
    assert.equal(result.bindings.length, 6);
  } finally {
    noKey.cleanup();
  }
});

test("无 llm.json → imported:false；凭据 sink 回含明文句柄被拦截", async () => {
  const empty = await setup("empty", undefined);
  try {
    const result = await importLlmJson(empty.pctx, { projectId: empty.projectId });
    assert.equal(result.imported, false);
    assert.equal(result.reason, "no_usable_llm_json");
  } finally {
    empty.cleanup();
  }

  const leaking = await setup("leak", BASE_CONFIG);
  try {
    await assert.rejects(
      () =>
        importLlmJson(leaking.pctx, {
          projectId: leaking.projectId,
          writeCredential: async ({ apiKey }) => `bad:${apiKey}`,
        }),
      (err) => { assert.equal(err.code, "INTERNAL_ERROR"); return true; },
    );
  } finally {
    leaking.cleanup();
  }
});
