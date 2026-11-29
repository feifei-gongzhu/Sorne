/**
 * 工作记忆（Working Memory）—— 一次运行内「我读过什么、看到了什么」的有界轨迹。
 *
 * 机制出处：MemWalker（arXiv:2310.05029 §3.3）。论文要点与本实现的对应：
 *   1. **树是静态的、工作记忆是动态的**：资产/战局树由数据决定、导航不改它；工作记忆
 *      累积「本次轨迹上已访问节点」的内容，注入后续 prompt。
 *   2. **工作记忆真的有用**：论文实测消融工作记忆掉 5–13% 准确率——因为回退/回溯后
 *      模型需要靠它保持方向感。我们此前的每次读取都是无状态的，读完即忘。
 *   3. **有界**：论文把它截断到上下文窗口内。这里给显式字节/token 上限，超出时**丢最早
 *      的条目**（不是丢最新的——最新轨迹对当前决策最相关），并在文本里显式标注丢了多少。
 *   4. **只记导航结果，不记原始全文**：和论文一致（工作记忆是「访问过哪些节点」的记录，
 *      不是原文副本）。正文仍靠 read_evidence_slice 按编号重读。
 *
 * 与 PTT 的分工：PTT 是「战局现在长什么样」（全局、可重建）；工作记忆是「这一轮我走过
 * 哪条路」（局部、只对当前运行有意义）。前者每次运行重建，后者跨轮累积但按运行隔离。
 */
import { getStore } from "./record-service.mjs";
import { createHash } from "node:crypto";

/** 工作记忆默认上限（字符）；≈ 1000 token。 */
const DEFAULT_MAX_CHARS = 4_000;
/** 单条记忆的摘要截断长度。 */
const ENTRY_CHARS = 160;

export const MEMORY_KINDS = Object.freeze({
  open: "打开",
  children: "列子节点",
  search: "检索",
  follow: "顺关系",
  parent: "回父节点",
  evidence: "读证据",
  record: "读记录",
  blob: "读原件",
});

/**
 * 记录一条导航记忆（幂等追加；同一运行内按时间顺序）。
 *
 * 写入落在 `material_read_logs` 之外的一张轻表上——导航读取不等于材料读取：前者是
 * 结构导航（读树/列子节点/顺关系），后者是证据切片（已有 material_read_logs 覆盖）。
 * 用一张表承载工作记忆，既保留「谁在哪个运行里读过什么」的审计面，又能按运行重建轨迹。
 *
 * @param {object} pctx
 * @param {{ projectId: string, runId?: string|null, attemptId?: string|null,
 *           role: string, actorId: string, kind: string,
 *           nodeId: string, summary?: string, cursor?: string|null }} input
 * @returns {Promise<{ id: string, seq: number }>}
 */
export async function pushWorkingMemory(pctx, {
  projectId, runId = null, attemptId = null, role, actorId, kind, nodeId, summary = "", cursor = null,
} = {}) {
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const key = memoryKey({ runId, attemptId, role, actorId });
    const seq = db.prepare(
      "SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM working_memory WHERE project_id = ? AND memory_key = ?",
    ).get(projectId, key).next;
    // seq 是按 memory_key 各自计数的，所以 id 必须把 key 的摘要也带进来——否则两个
    // 不同 run 的第一条记忆会撞成同一个 id（UNIQUE 失败，轨迹整条丢失）。
    const keyTag = createHash("sha256").update(key).digest("hex").slice(0, 6);
    const id = `WM-${projectId}-${keyTag}-${String(seq).padStart(4, "0")}`;
    db.prepare(
      `INSERT INTO working_memory
         (id, project_id, memory_key, run_id, attempt_id, role, actor_id,
          kind, node_id, summary, cursor, seq, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id, projectId, key, runId, attemptId, role, actorId,
      kind, nodeId, String(summary ?? "").slice(0, ENTRY_CHARS), cursor, seq, new Date().toISOString(),
    );
    return { id, seq };
  });
}

function memoryKey({ runId, attemptId, role, actorId }) {
  // 作用域优先级：run → attempt → 「角色 × actor」。
  //   - run：一次原生运行（适配器一定会给，因此实际上所有角色都按 run 隔离）；
  //   - attempt：没有 run 记录时的等价作用域（直接调域层/测试场景）；
  //   - 角色×actor：两者都没有时的兜底。
  // 与 MemWalker 一致：工作记忆是「一次导航会话的轨迹」，新会话从空开始
  // （planner 每次唤醒都是新会话，跨唤醒的连续性由待办承担，不由轨迹承担）。
  if (runId) return `run:${runId}`;
  if (attemptId) return `attempt:${attemptId}`;
  return `actor:${role}:${actorId}`;
}

/**
 * 读取某次运行的工作记忆并渲染成可注入文本（最近优先，超限丢最早的）。
 *
 * @param {object} pctx
 * @param {{ projectId: string, runId?: string|null, attemptId?: string|null,
 *           role: string, actorId: string, maxChars?: number }} input
 * @returns {Promise<{ text: string, entries: number, dropped: number }>}
 */
export async function renderWorkingMemory(pctx, {
  projectId, runId = null, attemptId = null, role, actorId, maxChars = DEFAULT_MAX_CHARS,
} = {}) {
  const store = await getStore(pctx);
  return store.runSerial((db) => renderWorkingMemoryWithDb(db, {
    projectId, runId, attemptId, role, actorId, maxChars,
  }));
}

/**
 * renderWorkingMemory 的同步内核：调用方已持 db 句柄（例如在信封的 runSerial 内，
 * 不能再次进 runSerial 造成重入）时用它。
 *
 * @param {object} db - 域层数据库句柄。
 * @returns {{ text: string, entries: number, dropped: number }}
 */
export function renderWorkingMemoryWithDb(db, {
  projectId, runId = null, attemptId = null, role, actorId, maxChars = DEFAULT_MAX_CHARS,
} = {}) {
  const rows = db.prepare(
    `SELECT id, kind, node_id, summary, cursor, seq, created_at
       FROM working_memory
      WHERE project_id = ? AND memory_key = ?
      ORDER BY seq ASC`,
  ).all(projectId, memoryKey({ runId, attemptId, role, actorId }));
  if (rows.length === 0) return { text: "", entries: 0, dropped: 0 };

  // 从最新往回装，装满为止——最新轨迹对当前决策最相关（论文的工作记忆同样强调
  // 「沿轨迹累积」，而非等权保留全部历史）。
  const budget = Math.max(200, Number(maxChars) || DEFAULT_MAX_CHARS);
  const kept = [];
  let used = 0;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    const line = `- [${MEMORY_KINDS[row.kind] ?? row.kind}] ${row.node_id}${row.cursor ? ` @${row.cursor}` : ""}`
      + (row.summary ? `：${row.summary}` : "");
    if (used + line.length + 1 > budget) break;
    kept.push(line);
    used += line.length + 1;
  }
  kept.reverse();
  const dropped = rows.length - kept.length;

  return {
    text: [
      "【本次轨迹（工作记忆，最近优先，超出预算的早期条目已丢弃）】",
      ...kept,
      dropped > 0 ? `- …更早的 ${dropped} 条导航记录已丢弃（需要时按编号重读）` : "",
    ].filter(Boolean).join("\n"),
    entries: kept.length,
    dropped,
  };
}

/** 清空某次运行/某角色的工作记忆（运行结束或显式重置时调用）。 */
export async function clearWorkingMemory(pctx, { projectId, runId = null, attemptId = null, role, actorId } = {}) {
  const store = await getStore(pctx);
  return store.runSerial((db) => db.prepare(
    "DELETE FROM working_memory WHERE project_id = ? AND memory_key = ?",
  ).run(projectId, memoryKey({ runId, attemptId, role, actorId })).changes);
}
