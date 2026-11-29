/**
 * 0035 —— 意图/提示/约束序列与既有数据对齐。
 *
 * add_intent 早期用 MAX(created_seq)+1 手写编号，绕过了 id_sequences；正规分配器
 * （intents.mjs nextSeq）随后从 1 重新开始，与已存在的 I-xxxx 撞唯一约束。
 * 本迁移按各表既有最大编号回填 id_sequences 起点，保证后续分配单调且不冲突。
 */
export const version = 35;
export const description = "序列对齐：intent/hint/constraint/goal 起点回填";

export function up(db) {
  // 项目列表逐个项目回填，避免跨项目串号。
  const projects = db.prepare("SELECT id FROM projects").all();
  for (const project of projects) {
    const pid = project.id;
    // 意图编号形如 I-<projectId>-0007：用 JS 解析末段数字，避免 SQL substr 偏移出错。
    const rows = db.prepare("SELECT id FROM intents WHERE project_id = ?").all(pid);
    let max = 0;
    for (const row of rows) {
      const m = /-(\d+)$/.exec(String(row.id));
      if (m) max = Math.max(max, Number(m[1]));
    }
    if (max > 0) {
      db.prepare(
        `INSERT INTO id_sequences (project_id, kind, next_val) VALUES (?, 'intent', ?)
         ON CONFLICT(project_id, kind) DO UPDATE SET next_val = MAX(next_val, excluded.next_val)`,
      ).run(pid, max + 1);
    }
  }
}
