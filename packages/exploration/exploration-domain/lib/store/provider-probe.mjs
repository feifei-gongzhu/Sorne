/**
 * T17 —— provider 探测租约（设计报告 §12.4 第 4/5 步、§23.5；T17）。
 *
 * 退避结束后的恢复探测必须单点、可审计、且不受迟到回执影响：
 *   - 同一 provider_key 同一时刻只允许一个探测者（PROBE_HELD 给其他人）；
 *   - 探测借约带递增 generation，迟到结果（旧 generation）只留审计，不改断路状态；
 *   - 探测成功写真实成功记录并解除配置级阻断（recordProviderSuccess）；
 *     探测失败按失败种类重新进入退避（recordProviderFailure）。
 *
 * 本模块只做租约与结果应用；何时探测由调度器决定（拿到健康状态与 next_retry_at 后）。
 */
import { apiError } from "../errors.mjs";
import { getStore } from "./record-service.mjs";
import { readProviderHealth, recordProviderFailure, recordProviderSuccess } from "./provider-health.mjs";

function viewLease(row) {
  return row
    ? {
        provider_key: row.provider_key,
        owner_id: row.owner_id,
        generation: row.generation,
        expires_at: row.expires_at,
        updated_at: row.updated_at,
      }
    : null;
}

/**
 * 获取探测权。
 * @returns {{ acquired: boolean, lease: object, reason?: string, heldBy?: string }}
 */
export async function acquireProbeLease(pctx, { providerKey, ownerId, ttlMs = 30_000, now = null } = {}) {
  if (!providerKey || typeof providerKey !== "string") throw apiError("BAD_REQUEST", "acquireProbeLease 需要 providerKey");
  if (!ownerId || typeof ownerId !== "string") throw apiError("BAD_REQUEST", "acquireProbeLease 需要 ownerId");
  const ttl = Math.max(1_000, Number(ttlMs) || 30_000);
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const ts = now ? Date.parse(now) : Date.now();
    const at = new Date(ts).toISOString();
    const expires = new Date(ts + ttl).toISOString();
    const current = db.prepare("SELECT * FROM provider_probe_leases WHERE provider_key = ?").get(providerKey);
    if (!current) {
      db.prepare(
        "INSERT INTO provider_probe_leases (provider_key, owner_id, generation, expires_at, updated_at) VALUES (?, ?, 1, ?, ?)",
      ).run(providerKey, ownerId, expires, at);
      return { acquired: true, lease: viewLease(db.prepare("SELECT * FROM provider_probe_leases WHERE provider_key = ?").get(providerKey)) };
    }
    const live = Date.parse(current.expires_at) > ts;
    if (live && current.owner_id !== ownerId) {
      return { acquired: false, reason: "PROBE_HELD", heldBy: current.owner_id, lease: viewLease(current) };
    }
    if (live) {
      db.prepare("UPDATE provider_probe_leases SET expires_at = ?, updated_at = ? WHERE provider_key = ?")
        .run(expires, at, providerKey);
      return { acquired: true, lease: viewLease(db.prepare("SELECT * FROM provider_probe_leases WHERE provider_key = ?").get(providerKey)) };
    }
    // 过期接管：generation + 1；旧 generation 的迟到结果将被拒绝。
    db.prepare(
      "UPDATE provider_probe_leases SET owner_id = ?, generation = generation + 1, expires_at = ?, updated_at = ? WHERE provider_key = ?",
    ).run(ownerId, expires, at, providerKey);
    return { acquired: true, lease: viewLease(db.prepare("SELECT * FROM provider_probe_leases WHERE provider_key = ?").get(providerKey)) };
  });
}

/**
 * 应用探测结果（只有当前 generation 才能改变断路状态；迟到结果标 stale）。
 * @returns {{ applied: boolean, stale: boolean, generation: number, health?: object }}
 */
export async function recordProbeOutcome(pctx, {
  providerKey,
  generation,
  ok,
  errorKind = "provider_error",
  now = null,
} = {}) {
  const store = await getStore(pctx);
  const applied = await store.runSerial((db) => {
    const current = db.prepare("SELECT * FROM provider_probe_leases WHERE provider_key = ?").get(providerKey);
    if (!current) return false;
    if (Number(current.generation) !== Number(generation)) return false;
    // 当前代次：探测完成即释放租约（删除行，下次探测重新从 generation 1 起或由接管推进）。
    db.prepare("DELETE FROM provider_probe_leases WHERE provider_key = ?").run(providerKey);
    void now;
    return true;
  });

  if (!applied) {
    return { applied: false, stale: true, generation: Number(generation), note: "迟到或已过期的探测回执：保留审计，不改变当前断路状态（§23.5）" };
  }
  if (ok === true) {
    await recordProviderSuccess(pctx, providerKey);
    return { applied: true, stale: false, generation: Number(generation), health: await readProviderHealth(pctx, providerKey) };
  }
  await recordProviderFailure(pctx, providerKey, errorKind);
  return { applied: true, stale: false, generation: Number(generation), health: await readProviderHealth(pctx, providerKey) };
}

/** 读探测租约（诊断/测试）。 */
export async function readProbeLease(pctx, { providerKey } = {}) {
  const store = await getStore(pctx);
  return store.runSerial((db) => viewLease(db.prepare("SELECT * FROM provider_probe_leases WHERE provider_key = ?").get(providerKey)));
}
