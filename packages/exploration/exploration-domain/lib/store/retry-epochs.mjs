/**
 * T18 —— 方向重试周期（报告 §12.3）。
 *
 * 搁置方向被人工重新开启或条件变化后，建立新的 retry_epoch：
 *   - 旧 retry_count 落到 epoch 行（previous_retry_count）保留审计；
 *   - intents.retry_count 重置为 0，新周期从零计数；
 *   - 只追加，不改写历史；完成其他问题不清零本问题预算。
 */
import { apiError } from "../errors.mjs";
import { getStore } from "./record-service.mjs";

function viewEpoch(row) {
  return row
    ? {
        id: row.id,
        project_id: row.project_id,
        intent_id: row.intent_id,
        epoch: row.epoch,
        previous_retry_count: row.previous_retry_count,
        reason: row.reason,
        actor: row.actor,
        started_at: row.started_at,
      }
    : null;
}

/** 开启新周期。可重复调用（每次 +1）。 */
export async function startRetryEpoch(pctx, { projectId, intentId, reason, actor = "user" } = {}) {
  if (!intentId) throw apiError("BAD_REQUEST", "startRetryEpoch 需要 intentId");
  if (!reason || typeof reason !== "string") throw apiError("BAD_REQUEST", "startRetryEpoch 需要 reason（为何重新开启）");
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const intent = db.prepare(
      "SELECT id, status, retry_count, retry_limit FROM intents WHERE project_id = ? AND id = ?",
    ).get(projectId, intentId);
    if (!intent) throw apiError("INVALID_REFERENCE", `意图不存在：${intentId}`, { intent_id: intentId });
    const last = db.prepare(
      "SELECT COALESCE(MAX(epoch), 0) AS e FROM intent_retry_epochs WHERE project_id = ? AND intent_id = ?",
    ).get(projectId, intentId).e;
    const epoch = last + 1;
    const ts = new Date().toISOString();
    db.prepare(
      `INSERT INTO intent_retry_epochs (id, project_id, intent_id, epoch, previous_retry_count, reason, actor, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(`EPOCH-${intentId}-${epoch}`, projectId, intentId, epoch, intent.retry_count ?? 0, reason, actor, ts);
    db.prepare("UPDATE intents SET retry_count = 0 WHERE project_id = ? AND id = ?").run(projectId, intentId);
    return {
      epoch: viewEpoch(db.prepare("SELECT * FROM intent_retry_epochs WHERE id = ?").get(`EPOCH-${intentId}-${epoch}`)),
      reset: { retry_count: 0, retry_limit: intent.retry_limit },
    };
  });
}

/** 读一个意图的全部周期（按 epoch 升序）。 */
export async function listRetryEpochs(pctx, { projectId, intentId } = {}) {
  const store = await getStore(pctx);
  return store.runSerial((db) => db
    .prepare("SELECT * FROM intent_retry_epochs WHERE project_id = ? AND intent_id = ? ORDER BY epoch")
    .all(projectId, intentId)
    .map(viewEpoch));
}
