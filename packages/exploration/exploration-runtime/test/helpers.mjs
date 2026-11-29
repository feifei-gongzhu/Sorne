/**
 * 测试工具。makeTempDir 语义与 exploration-domain test/helpers.mjs 一致
 * （每用例独立 mkdtemp 临时目录，收尾删除，不触碰真实数据目录）；
 * seedIntent 为真实库行事种入（exploration-domain test/attempts.test.mjs:104-130
 * 同一 SQL，intents 端点属 C1，按 B1/C2 先例直接种入）。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getStore } from "@deepseek-ai/exploration-domain/lib/store/record-service.mjs";

export const QUIET = { info: () => {}, warn: () => {}, error: () => {} };

export function makeTempDir(prefix = "exploration-runtime-test-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** 收尾删除临时目录（幂等）。 */
export function removeTempDir(dir) {
  rmSync(dir, { recursive: true, force: true });
}

/** 真实库行事种入意图（同 exploration-domain test/attempts.test.mjs seedIntent）。 */
export async function seedIntent(pctx, projectId, overrides = {}) {
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const id = overrides.id ?? `I-${7000 + Math.floor(Math.random() * 2999)}`;
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO intents (id, project_id, goal_id, question, rationale, kind, target_asset_ids,
         basis_refs, prerequisite_refs, scope_revision, condition_requirements, success_criteria,
         deliverables, priority, budget, resume_conditions, status, state_version, plan_revision,
         created_at, created_by, created_seq, updated_seq)
       VALUES (?, ?, NULL, ?, '', ?, ?, '[]', ?, NULL, '[]', ?, '[]', 5, ?, '[]', ?, 1, NULL, ?, 'seed', 1, 0)`,
    ).run(
      id,
      projectId,
      overrides.question ?? "确认登录相关入口",
      overrides.kind ?? "investigate",
      JSON.stringify(overrides.target_asset_ids ?? []),
      JSON.stringify(overrides.prerequisite_refs ?? []),
      // success_criteria：上下文传递测试需要它进 system prompt 的意图块（ARTEX 的
      // 「完成条件」是意图不可省略的一部分）；缺省仍为空串，与既有用例一致。
      overrides.successCriteria ?? "",
      JSON.stringify(overrides.budget ?? {}),
      overrides.status ?? "queued",
      now,
    );
    return id;
  });
}

/** 读取单条 tool_calls 行（网关落定断言用）。 */
export async function toolCallRow(pctx, projectId, toolCallId) {
  const store = await getStore(pctx);
  return store.runSerial((db) => db.prepare("SELECT * FROM tool_calls WHERE project_id = ? AND id = ?").get(projectId, toolCallId));
}

/** 统计项目 tool_calls 行数。 */
export async function toolCallCount(pctx, projectId) {
  const store = await getStore(pctx);
  return store.runSerial((db) => db.prepare("SELECT COUNT(*) AS c FROM tool_calls WHERE project_id = ?").get(projectId).c);
}

/** 伪工具执行（ToolExecution 形状的最小投影；对象身份即 WeakMap 键）。 */
export function fakeExec(name, args, agent, signal = new AbortController().signal) {
  return { callId: `call-${Math.random().toString(36).slice(2)}`, rootCallId: "root", name, arguments: args, agent, signal, token: Symbol("exec") };
}
