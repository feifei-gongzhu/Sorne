/**
 * T17 —— 失败域分类与 provider 探测租约。
 *
 * 覆盖（报告 §12.3、§12.4、§23.5）：
 *   - provider 故障不进入方向预算（429/5xx/超时/凭据），凭据错误需用户处理；
 *   - executor/target 计入预算；control/domain 不计入；
 *   - 未识别错误落 executor 且带 unclassified 标记；
 *   - 探测租约：单点、generation 递增、迟到回执不改断路状态、成功后写真实成功记录。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

import {
  classifyFailure,
  countsTowardDirectionBudget,
} from "../lib/store/failure-domains.mjs";
import {
  acquireProbeLease,
  readProbeLease,
  recordProbeOutcome,
} from "../lib/store/provider-probe.mjs";
import { readProviderHealth } from "../lib/store/provider-health.mjs";
import { makeTempDir } from "./helpers.mjs";

const logger = { info: () => {}, warn: () => {}, error: () => {} };

function pctxFor(t, prefix) {
  const dir = makeTempDir(prefix);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dataDir: dir, logger };
}

test("失败域分类：provider 不计预算，executor/target 计入，control/domain 不计入", () => {
  const rate = classifyFailure({ code: "rate_limit" });
  assert.equal(rate.domain, "provider");
  assert.equal(rate.countsTowardBudget, false);
  assert.equal(countsTowardDirectionBudget(rate.domain), false);

  const http = classifyFailure({ status: 503 });
  assert.equal(http.domain, "provider");

  const auth = classifyFailure({ code: "invalid_credential" });
  assert.equal(auth.domain, "provider");
  assert.equal(auth.needsUser, true, "凭据错误需要用户处理（不自动重试）");

  const lease = classifyFailure({ code: "lease_expired" });
  assert.equal(lease.domain, "executor");
  assert.equal(lease.countsTowardBudget, true);

  const tool = classifyFailure({ code: "tool_failed" });
  assert.equal(tool.domain, "target");
  assert.equal(tool.countsTowardBudget, true);

  const cancel = classifyFailure({ code: "user_cancel" });
  assert.equal(cancel.domain, "control");
  assert.equal(cancel.countsTowardBudget, false);

  const premise = classifyFailure({ code: "premise_invalid" });
  assert.equal(premise.domain, "domain");
  assert.equal(premise.countsTowardBudget, false);

  const unknown = classifyFailure({ message: "something odd happened" });
  assert.equal(unknown.domain, "executor");
  assert.equal(unknown.unclassified, true, "未识别错误必须显式标记，不能被当成模型抖动");
});

test("探测租约：单点、迟到回执不改断路状态、成功写真实成功记录", async (t) => {
  const pctx = pctxFor(t, "sorne-probe-");
  const providerKey = "PRJ-1/worker/stub@rev1";

  const first = await acquireProbeLease(pctx, { providerKey, ownerId: "probe-a", ttlMs: 60_000 });
  assert.equal(first.acquired, true);
  assert.equal(first.lease.generation, 1);

  const rival = await acquireProbeLease(pctx, { providerKey, ownerId: "probe-b", ttlMs: 60_000 });
  assert.equal(rival.acquired, false);
  assert.equal(rival.reason, "PROBE_HELD");

  // 迟到回执（错误代次）不改变状态。
  const stale = await recordProbeOutcome(pctx, { providerKey, generation: 99, ok: true });
  assert.equal(stale.applied, false);
  assert.equal(stale.stale, true);

  // 正确代次的成功回执：写真实成功记录并释放租约。
  const applied = await recordProbeOutcome(pctx, { providerKey, generation: 1, ok: true });
  assert.equal(applied.applied, true);
  assert.ok(applied.health?.last_success_at, `应记录成功时间：${JSON.stringify(applied.health)}`);
  assert.equal(await readProbeLease(pctx, { providerKey }), null, "探测完成后租约释放");

  // 租约过期 → 接管换代。
  const held = await acquireProbeLease(pctx, { providerKey, ownerId: "probe-a", ttlMs: 60_000, now: new Date(Date.now() - 120_000).toISOString() });
  assert.equal(held.acquired, true);
  const takeover = await acquireProbeLease(pctx, { providerKey, ownerId: "probe-c", ttlMs: 60_000 });
  assert.equal(takeover.acquired, true);
  assert.equal(takeover.lease.generation, 2, "过期接管 generation+1");

  // 失败回执按失败种类进入退避。
  const failed = await recordProbeOutcome(pctx, { providerKey, generation: 2, ok: false, errorKind: "rate_limit" });
  assert.equal(failed.applied, true);
  const health = await readProviderHealth(pctx, providerKey);
  assert.equal(health.consecutive_failures, 1);
  assert.ok(health.next_retry_at, "失败后应设置下次重试时间");
});
