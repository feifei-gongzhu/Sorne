/**
 * PTT（Pentesting Task Tree）—— 有界战局树的序列化渲染。
 *
 * 机制出处：PentestGPT（arXiv:2308.06782 §3.2）的 Pentesting Task Tree。论文要点与本实现
 * 的对应关系：
 *   1. **树而非列表**：整场交战的战局是一棵「目标 → 意图 → 产出」的节点树，序列化成
 *      嵌套条目（nested bullet points）给模型读——模型读得懂树，也不必读全量记录。
 *   2. **有界**：论文把推理侧状态存成「固定的一段 token」（roughly a fixed chunk of
 *      tokens），会话在多轮之间复制这段状态而不是重放历史。这里给 makeTaskTree 一个
 *      显式 budgetTokens，超预算时按「先塌叶子细节、再塌已完成分支、最后只留计数」的
 *      顺序降级，绝不静默超限。
 *   3. **内部节点只给计数、叶子才给细节**：树的每层是对下层的摘要（论文的 A(n) 属性
 *      集）；我们不把整条观察正文塞进树，只给截断的一行 + 编号，需要全文时用阅读工具
 *      按编号展开（这套读取入口在本仓已有：read_open / read_record / read_evidence_slice）。
 *   4. **只有叶子会变**：论文要求每轮动作后只有叶子可改，结构由程序校验（防模型幻觉改
 *      树）。这里同构：树完全由数据库当前状态**重新渲染**，模型不能提交/改写树本身——
 *      它只能通过 submit_plan / submit_findings 等既有写入路径改真实记录，渲染是纯投影。
 *
 * 与 MemWalker（arXiv:2310.05029）的分工：那是「怎么在长材料里导航」，本文件是「战局
 * 本身怎么压缩成树」。前者对应阅读工具族（open/children/follow），后者对应本模块。
 *
 * 设计取舍（如实标注）：
 *   - 叶子只挂「观察/漏洞」两类产出；采集（capture）不直接进树，避免噪声——采集是证据，
 *     结论才是树的内容（论文同样只让结论进 PTT）。
 *   - 已完成意图默认折叠为计数；只有 running / 最近 N 条 resolved 展开细节。理由是
 *     planner 关心的是「现在往哪走」，历史靠 read_record 回查。
 */

/** 树的降级档位：0=全展开 → 1=塌叶子正文 → 2=塌已完成意图 → 3=只留状态计数。 */
const LEVELS = Object.freeze({ full: 0, collapseLeaves: 1, collapseDone: 2, countsOnly: 3 });

function truncate(text, max) {
  const value = String(text ?? "").replace(/\s+/g, " ").trim();
  if (value.length <= max) return value;
  return value.slice(0, max) + "…";
}

/** JSON 数组列的成员个数（损坏/缺失记 0，不抛）。 */
function countJsonArray(value) {
  if (Array.isArray(value)) return value.length;
  if (typeof value !== "string" || value.trim() === "") return 0;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    return 0;
  }
}

function indent(depth) {
  return "  ".repeat(depth);
}

/**
 * 读取战局树的数据面（纯读，不写库）。
 *
 * 结构：goal（可有可无）→ intent（按状态分组）→ leaf（observation / vulnerability）。
 * 意图与叶子的关联走 submissions：submission.commit_seq 就是同事务写入记录的 created_seq
 * （task-chain.md §2 的稳定关联口径），attempts 提供 intent_id。
 *
 * @returns {{ goals: Array, intents: Array, leavesByIntent: Map<string, Array>,
 *             orphanLeaves: Array, counts: object }}
 */
export function collectTaskTree(db, { projectId }) {
  const goals = db.prepare(
    `SELECT id, parent_goal_id, statement, status FROM goals
      WHERE project_id = ? ORDER BY created_seq`,
  ).all(projectId);

  const intents = db.prepare(
    // target_asset_ids / basis_refs：planner 声明的锚点。渲染时只显示「有几个」，
    // 用于让 planner 一眼看出哪些方向是有依据的、哪些是空想的（不展开内容，
    // 保持每行一条的紧凑度）。解析在 JS 侧做，避免依赖 SQLite 的 JSON 函数版本。
    `SELECT id, goal_id, question, kind, status, priority, plan_revision, created_seq,
            target_asset_ids, basis_refs
       FROM intents WHERE project_id = ? ORDER BY created_seq`,
  ).all(projectId).map((row) => ({
    ...row,
    anchor_assets: countJsonArray(row.target_asset_ids),
    anchor_refs: countJsonArray(row.basis_refs),
  }));

  // 叶子：一次提交在同一 commit_seq 上写下的观察与漏洞。
  // UNION 分支不写 ORDER BY（SQLite 对复合查询的排序列按输出列解析，容易歧义）；
  // 顺序在 JS 侧按 created_seq 稳定排序，语义不变且更可读。
  const leafRows = db.prepare(
    `SELECT a.intent_id AS intent_id, 'observation' AS leaf_kind, o.id, o.statement AS text,
            o.created_seq
       FROM submissions s
       JOIN attempts a ON a.project_id = s.project_id AND a.id = s.attempt_id
       JOIN observations o ON o.project_id = s.project_id AND o.created_seq = s.commit_seq
      WHERE s.project_id = ? AND s.commit_seq IS NOT NULL
      UNION ALL
     SELECT a.intent_id AS intent_id, 'vulnerability' AS leaf_kind, v.id,
            (v.category || ' · ' || v.status || ' · ' || v.severity) AS text,
            v.created_seq
       FROM submissions s
       JOIN attempts a ON a.project_id = s.project_id AND a.id = s.attempt_id
       JOIN vulnerabilities v ON v.project_id = s.project_id AND v.created_seq = s.commit_seq
      WHERE s.project_id = ? AND s.commit_seq IS NOT NULL`,
  ).all(projectId, projectId).sort((a, b) => a.created_seq - b.created_seq);

  const leavesByIntent = new Map();
  const knownIntent = new Set(intents.map((row) => row.id));
  const orphanLeaves = [];
  for (const row of leafRows) {
    if (row.intent_id && knownIntent.has(row.intent_id)) {
      if (!leavesByIntent.has(row.intent_id)) leavesByIntent.set(row.intent_id, []);
      leavesByIntent.get(row.intent_id).push(row);
    } else {
      orphanLeaves.push(row);
    }
  }

  const counts = {
    goals: goals.length,
    intents: intents.length,
    byStatus: {},
    leaves: leafRows.length,
    vulnerabilities: leafRows.filter((row) => row.leaf_kind === "vulnerability").length,
  };
  for (const row of intents) counts.byStatus[row.status] = (counts.byStatus[row.status] ?? 0) + 1;

  return { goals, intents, leavesByIntent, orphanLeaves, counts };
}

/**
 * 渲染有界战局树。
 *
 * @param {object} db - 域层数据库句柄。
 * @param {{ projectId: string, budgetTokens?: number, recentDone?: number,
 *           maxLive?: number, leafTextChars?: number }} options
 *   - budgetTokens：固定 token 块的上限（默认 1200，≈4800 字符）。超限自动降级。
 *   - recentDone：展开细节的已完成意图条数（默认 8）。
 *   - maxLive：**活意图（open/running/proposed/blocked）的展示上限**（默认 30）。
 *     这一条是硬的：ARTEX 的 graph_overview 同样用 `openIntentsCap = 30` 截断
 *     （agent/tools.go:411-438），未截断时 278 条 running 会把整棵树撑爆、直接跌到
 *     「只留计数」档——那等于 planner 拿不到任何意图编号，正是 PTT 最该避免的情况。
 *     超出部分显式给「另有 N 条」，真实总数保持在标题行，不静默丢。
 *   - leafTextChars：叶子正文截断长度（默认 90 字符）。
 * @returns {{ text: string, level: number, budget_tokens: number, used_tokens: number,
 *             counts: object, truncated: boolean, live_hidden: number }}
 */
function estimateTokens(text) {
  const s = String(text ?? "");
  if (s.length === 0) return 0;
  let nonAscii = 0;
  for (let i = 0; i < s.length; i += 1) {
    if (s.charCodeAt(i) > 0x7f) nonAscii += 1;
  }
  return Math.ceil(nonAscii / 1.4 + (s.length - nonAscii) / 4);
}

export function makeTaskTree(db, {
  projectId, budgetTokens = 2800, recentDone = 8, maxLive = 30, leafTextChars = 90,
} = {}) {
  const data = collectTaskTree(db, { projectId });
  const budget = Math.max(200, Number(budgetTokens) || 2800);
  const liveCap = Math.max(1, Number(maxLive) || 30);

  // 逐档尝试：先全展开，超预算就降一档，直到放得下或到最低档。
  const order = [LEVELS.full, LEVELS.collapseLeaves, LEVELS.collapseDone, LEVELS.countsOnly];
  let rendered = null;
  for (const level of order) {
    const { text, liveHidden } = renderAtLevel(data, { level, recentDone, liveCap, leafTextChars });
    const used = estimateTokens(text);
    rendered = { text, level, used, liveHidden };
    if (used <= budget) break;
  }

  return {
    text: rendered.text,
    level: rendered.level,
    budget_tokens: budget,
    used_tokens: rendered.used,
    counts: data.counts,
    truncated: rendered.level > LEVELS.full,
    live_hidden: rendered.liveHidden ?? 0,
  };
}

function renderAtLevel(data, { level, recentDone, liveCap, leafTextChars }) {
  const lines = [];
  const { goals, intents, leavesByIntent, orphanLeaves, counts } = data;

  lines.push(`战局树（目标 ${counts.goals} · 意图 ${counts.intents} · 产出 ${counts.leaves} · 其中漏洞 ${counts.vulnerabilities}）`);

  if (level === LEVELS.countsOnly) {
    const statusText = Object.entries(counts.byStatus)
      .sort((a, b) => b[1] - a[1])
      .map(([status, count]) => `${status} ${count}`)
      .join(" · ");
    lines.push(`- 意图状态：${statusText || "（无）"}`);
    lines.push("- 细节已折叠（超出上下文预算）；用 read_record / read_search 按编号取具体记录。");
    // 最低档把所有意图（含活意图）都折叠了：live_hidden 必须如实报告全部未完成意图数，
    // 否则调用方会以为「活意图都已展示」。
    const liveCount = intents.filter((row) => row.status !== "resolved" && row.status !== "cancelled").length;
    return { text: lines.join("\n"), liveHidden: liveCount };
  }

  // 意图按「未完成在前、已完成按时间倒序」排，保证 planner 先看到活的方向。
  const liveAll = intents.filter((row) => row.status !== "resolved" && row.status !== "cancelled");
  const done = intents
    .filter((row) => row.status === "resolved" || row.status === "cancelled")
    .sort((a, b) => b.created_seq - a.created_seq);
  // 活意图硬上限（ARTEX openIntentsCap 同义）：running 优先、再按优先级与创建序，
  // 保证正在跑的方向一定在视野里。
  const liveSorted = liveAll.slice().sort((a, b) => {
    if (a.status === "running" && b.status !== "running") return -1;
    if (b.status === "running" && a.status !== "running") return 1;
    if ((b.priority ?? 0) !== (a.priority ?? 0)) return (b.priority ?? 0) - (a.priority ?? 0);
    return a.created_seq - b.created_seq;
  });
  const live = liveSorted.slice(0, liveCap);
  const liveHidden = liveAll.length - live.length;
  const doneShown = level >= LEVELS.collapseDone ? [] : done.slice(0, recentDone);
  const doneHidden = done.length - doneShown.length;

  const intentLine = (row, depth) => {
    const goalTag = row.goal_id ? ` @${row.goal_id}` : "";
    // 锚点计数：planner 声明的资产/依据数量。让 planner 一眼分辨「有依据的方向」与
    // 「空想的方向」——此前这两个字段在库里躺着却不出现在任何读取面上。
    const anchorParts = [];
    if (row.anchor_assets > 0) anchorParts.push(`资产${row.anchor_assets}`);
    if (row.anchor_refs > 0) anchorParts.push(`依据${row.anchor_refs}`);
    const anchorTag = anchorParts.length > 0 ? `〔${anchorParts.join("·")}〕` : "〔无锚点〕";
    lines.push(`${indent(depth)}- [${row.status}] ${row.id}${goalTag} ${anchorTag} ${truncate(row.question, level >= LEVELS.collapseLeaves ? 60 : 110)}`);
    if (level >= LEVELS.collapseLeaves) return;
    const leaves = leavesByIntent.get(row.id) ?? [];
    for (const leaf of leaves) {
      const mark = leaf.leaf_kind === "vulnerability" ? "vuln" : "obs";
      lines.push(`${indent(depth + 1)}· ${mark} ${leaf.id}: ${truncate(leaf.text, leafTextChars)}`);
    }
  };

  // 有目标就把意图挂到目标下；没有目标（当前多数项目）就把意图作为根节点平铺。
  // 注意 unanchored 同时收「没有 goal_id」与「goal_id 指向不存在的目标」两类——
  // 后者若只按 `!goal_id` 过滤会被静默丢弃（目标被归档/迁移后的历史数据）。
  const goalIds = new Set(goals.map((goal) => goal.id));
  const isUnanchored = (row) => !row.goal_id || !goalIds.has(row.goal_id);
  if (goals.length > 0) {
    for (const goal of goals) {
      lines.push(`- [${goal.status}] ${goal.id} ${truncate(goal.statement, 110)}`);
      const own = live.filter((row) => row.goal_id === goal.id).concat(doneShown.filter((row) => row.goal_id === goal.id));
      for (const row of own) intentLine(row, 1);
    }
    const unanchored = live.filter(isUnanchored).concat(doneShown.filter(isUnanchored));
    if (unanchored.length > 0) {
      lines.push("- （未锚定到目标的意图）");
      for (const row of unanchored) intentLine(row, 1);
    }
  } else {
    for (const row of live) intentLine(row, 0);
    for (const row of doneShown) intentLine(row, 0);
  }

  const depth = goals.length > 0 ? 1 : 0;
  if (liveHidden > 0) {
    lines.push(`${indent(depth)}- …另有 ${liveHidden} 条未完成的意图未展开（按 running 优先截断；用 read_search 按关键词回查）`);
  }
  if (doneHidden > 0) {
    lines.push(`${indent(depth)}- …另有 ${doneHidden} 条已完成/已取消意图（用 read_search 按关键词回查）`);
  }
  if (level >= LEVELS.collapseLeaves) {
    const withLeaves = intents.filter((row) => (leavesByIntent.get(row.id) ?? []).length > 0).length;
    lines.push(`${indent(depth)}- 产出细节已折叠（${withLeaves} 条意图有观察/漏洞，共 ${counts.leaves} 条）；用 read_record / read_children 按编号展开。`);
  }
  if (orphanLeaves.length > 0) {
    lines.push(`- 未挂意图的产出 ${orphanLeaves.length} 条（无 attempt 关联），未展开。`);
  }

  const text = lines.join("\n");
  return { text, liveHidden };
}

/** 便于测试/诊断：只返回结构，不渲染。 */
export function taskTreeSummary(db, { projectId } = {}) {
  const data = collectTaskTree(db, { projectId });
  return {
    counts: data.counts,
    intents: data.intents.length,
    leaves: data.leavesByIntent.size,
    orphanLeaves: data.orphanLeaves.length,
  };
}
