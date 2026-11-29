/**
 * 操舵面存取（ARTEX add_hint / set_constraints / set_goals 同构）：
 *   - hints：人机接口写给规划者的方向提示，只追加，读最新有效集；
 *   - constraints：操作边界（allow / deny），注入规划与执行提示；
 *   - goals：复用既有 goals 表，只做增补。
 */
import { apiError } from "../errors.mjs";
import { getStore } from "./record-service.mjs";

/**
 * id_sequences 单调分配（与 intents/attempts 同一机制）：多个意图在同一事务里
 * 批量创建时，MAX(created_seq)+1 会算出同一个号并撞唯一约束。
 */
function nextSeq(db, projectId, kind) {
  db.prepare(
    "INSERT INTO id_sequences (project_id, kind, next_val) VALUES (?, ?, 1) ON CONFLICT(project_id, kind) DO NOTHING",
  ).run(projectId, kind);
  const row = db.prepare("SELECT next_val AS n FROM id_sequences WHERE project_id = ? AND kind = ?")
    .get(projectId, kind);
  db.prepare("UPDATE id_sequences SET next_val = ? WHERE project_id = ? AND kind = ?")
    .run(row.n + 1, projectId, kind);
  return row.n;
}

/** 人机接口：追加一条提示（add_hint）。 */
export async function addHint(pctx, { projectId, content, actor }) {
  if (typeof content !== "string" || content.trim() === "") {
    throw apiError("BAD_REQUEST", "提示内容不得为空");
  }
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const seq = nextSeq(db, projectId, "hint");
    const id = `HINT-${projectId}-${seq}`;
    db.prepare(
      `INSERT INTO project_hints (id, project_id, content, source, active, created_at, created_by, created_seq)
       VALUES (?, ?, ?, 'user', 1, ?, ?, ?)`,
    ).run(id, projectId, content.trim(), new Date().toISOString(), actor ?? "user", seq);
    return { id, project_id: projectId, content: content.trim() };
  });
}

/** 读取最新有效提示（规划/执行提示词注入用）。 */
export async function listHints(pctx, { projectId, limit = 20 }) {
  const store = await getStore(pctx);
  return store.db
    .prepare(`SELECT id, content, created_at, created_by FROM project_hints
               WHERE project_id = ? AND active = 1
               ORDER BY created_seq DESC LIMIT ?`)
    .all(projectId, Math.min(Math.max(limit, 1), 100));
}

/** 人机接口/目标拆解：登记操作约束（set_constraints）。 */
export async function addConstraints(pctx, { projectId, constraints, actor }) {
  if (!Array.isArray(constraints) || constraints.length === 0) {
    throw apiError("BAD_REQUEST", "constraints 必须是非空数组");
  }
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const created = [];
    let seq = nextSeq(db, projectId, "constraint");
    for (const item of constraints) {
      const type = item?.type;
      const statement = typeof item?.statement === "string" ? item.statement.trim() : "";
      if (type !== "allow" && type !== "deny") {
        throw apiError("BAD_REQUEST", "constraint.type 必须是 allow 或 deny");
      }
      if (statement === "") throw apiError("BAD_REQUEST", "constraint.statement 不得为空");
      const id = `CON-${projectId}-${seq}`;
      db.prepare(
        `INSERT INTO project_constraints (id, project_id, constraint_type, statement, active, created_at, created_by, created_seq)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
      ).run(id, projectId, type, statement, new Date().toISOString(), actor ?? "user", seq);
      created.push({ id, type, statement });
      seq += 1;
    }
    return { project_id: projectId, created };
  });
}

/** 读取有效约束（提示词注入用）。 */
export async function listConstraints(pctx, { projectId }) {
  const store = await getStore(pctx);
  return store.db
    .prepare(`SELECT id, constraint_type AS type, statement, created_at FROM project_constraints
               WHERE project_id = ? AND active = 1
               ORDER BY created_seq DESC LIMIT 100`)
    .all(projectId);
}

/** 目标拆解：登记目标（set_goals）。已存在同 statement 的有效目标则跳过。 */
export async function setGoals(pctx, { projectId, goals, actor }) {
  if (!Array.isArray(goals) || goals.length === 0) {
    throw apiError("BAD_REQUEST", "goals 必须是非空数组");
  }
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const existing = new Set(
      db.prepare("SELECT statement FROM goals WHERE project_id = ? AND status = 'open'")
        .all(projectId).map((row) => row.statement.trim()),
    );
    const created = [];
    let seq = nextSeq(db, projectId, "goal") - 1;
    for (const raw of goals) {
      const statement = typeof raw === "string" ? raw.trim() : String(raw?.statement ?? "").trim();
      if (statement === "") throw apiError("BAD_REQUEST", "goal 描述不得为空");
      if (existing.has(statement)) continue;
      seq += 1;
      const id = `G-${projectId}-${seq}`;
      db.prepare(
        `INSERT INTO goals (id, project_id, statement, status, created_at, created_by, created_seq, updated_seq)
         VALUES (?, ?, ?, 'open', ?, ?, ?, ?)`,
      ).run(id, projectId, statement, new Date().toISOString(), actor ?? "user", seq, seq);
      existing.add(statement);
      created.push({ id, statement });
    }
    return { project_id: projectId, created };
  });
}


/** 人机接口：直接注入一条高优先级意图（add_intent）。 */
export async function addIntent(pctx, { projectId, question, priority = 9, successCriteria = "", actor }) {
  if (typeof question !== "string" || question.trim() === "") {
    throw apiError("BAD_REQUEST", "question 不得为空");
  }
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    // 与 intents.mjs 同一分配器：MAX(created_seq)+1 在批量创建时会撞唯一约束。
    const seq = nextSeq(db, projectId, "intent");
    const id = `I-${projectId}-${String(seq).padStart(4, "0")}`;
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO intents (id, project_id, question, rationale, kind, priority, success_criteria,
         deliverables, status, created_at, created_by, created_seq, updated_seq)
       VALUES (?, ?, ?, ?, 'collect', ?, ?, '[]', 'proposed', ?, ?, ?, ?)`,
    ).run(
      id, projectId, question.trim(),
      "用户直接下发（主 agent add_intent）",
      Math.min(10, Math.max(0, Number(priority) || 9)),
      successCriteria, now, actor ?? "user", seq, seq,
    );
    return { intent_id: id, question: question.trim() };
  });
}
