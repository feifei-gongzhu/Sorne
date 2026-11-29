/**
 * T22 —— 流式可见文本的持久边界（报告 §8.5）。
 *
 * 适配器在收到原生 assistant 流帧时按有界频率 upsert（默认 250ms / 4KB 触发，
 * 由调用方节流），最终 attempt 提交后删除。读取方（inspect/HTTP）用本表判断
 * 「当前有未提交的可见文本」并给出 partial 标记与最后片段边界。
 */
import { apiError } from "../errors.mjs";
import { getStore } from "./record-service.mjs";

export async function upsertStreamPartial(pctx, {
  runId, attemptId, text, chunkIndex = 0, now = null,
} = {}) {
  if (!runId || !attemptId) throw apiError("BAD_REQUEST", "upsertStreamPartial 需要 runId 与 attemptId");
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const ts = now || new Date().toISOString();
    db.prepare(
      `INSERT INTO run_stream_partials (run_id, attempt_id, text, chunk_index, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(run_id, attempt_id) DO UPDATE SET
         text = excluded.text, chunk_index = excluded.chunk_index, updated_at = excluded.updated_at`,
    ).run(runId, attemptId, String(text ?? ""), Number(chunkIndex) || 0, ts);
    return { run_id: runId, attempt_id: attemptId, chunk_index: Number(chunkIndex) || 0, updated_at: ts };
  });
}

/** attempt 已提交（完整文本进了 session 事件）：删除边界行。 */
export async function clearStreamPartial(pctx, { runId, attemptId } = {}) {
  if (!runId || !attemptId) throw apiError("BAD_REQUEST", "clearStreamPartial 需要 runId 与 attemptId");
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    db.prepare("DELETE FROM run_stream_partials WHERE run_id = ? AND attempt_id = ?").run(runId, attemptId);
    return { cleared: true };
  });
}

/** 读该 run 的未提交片段（可多条，按 attempt 分）。 */
export async function listStreamPartials(pctx, { runId } = {}) {
  const store = await getStore(pctx);
  return store.runSerial((db) => db
    .prepare("SELECT attempt_id, text, chunk_index, updated_at FROM run_stream_partials WHERE run_id = ? ORDER BY updated_at")
    .all(runId)
    .map((row) => ({ ...row })));
}
