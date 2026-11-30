/**
 * T15 —— 有界工作上下文（报告 §11.1–§11.3）。
 *
 * 主群历史不进模型上下文：信封只装当前任务必需的最小集合，其余材料保留 ID 与
 * 读取入口（由阅读工具按需取）。预算按角色配置，超限时按优先级裁剪并记录原因。
 *
 * 优先级（高 → 低）：授权与项目目标 > 当前角色任务/执行身份 > 直接依据 =
 * 最新必要变化 > 阅读入口与书签 > 其余记录（仅 ID）。
 */
import { createHash } from "node:crypto";

import { apiError } from "../errors.mjs";
import { getStore } from "./record-service.mjs";
import { makeTaskTree } from "./task-tree.mjs";
import { listUnanchoredAssets } from "./ref-briefs.mjs";

const ROLES = Object.freeze(["main", "goals", "planner", "worker", "reporter", "verifier"]);

/** 角色默认预算（按中英混合真实 Token 估算重标定，保证长程任务 PTT/依据/缺口不塌缩）。 */
export const ROLE_BUDGETS = Object.freeze({
  main: 8_000,
  goals: 8_000,
  planner: 14_000,
  worker: 16_000,
  reporter: 12_000,
  verifier: 12_000,
});

const PRIORITY = Object.freeze({
  scope: 100,
  requirement: 96,
  ptt: 94, // PentestGPT 的战局树：整场态势的有界摘要，仅次于授权与需求
  task: 90,
  gaps: 85, // planner 的覆盖缺口（未被任何意图锚定的资产）
  basis: 80,
  changes: 70,
  reading: 50,
  history: 20,
});

/** PTT 在信封预算里的份额（其余留给需求/任务/材料入口）。 */
const PTT_BUDGET_RATIO = 0.25;

/** 省略段每次最多渲染多少个入口编号（防止入口清单本身撑爆预算）。 */
const OMITTED_REF_LIMIT = 8;

/**
 * 省略段 → 可解引用的入口文本。
 *
 * 约定（与 reports.mjs 的 `read_pointer` 同源）：**省内容不等于丢内容**——被预算裁掉的
 * 段必须留下能被模型直接调用的入口，否则「按需读取」只是句空话。
 *
 * 曾经只渲染条数（`（5 条引用）`）：数据库里 `omitted[].refs` 明明存着
 * `MSG-PRJ-0002-0007` 等完整编号，但文本里一个都没出现，模型看到「有 5 条引用」却
 * 无法解引用任何一个——指针存了、没递出去。
 *
 * 渲染成 `read_record(<id>)` / `read_open(<id>)` 的显式调用形态，模型可直接照抄。
 * 只列前 OMITTED_REF_LIMIT 条，其余以「等 N 条」收口。
 */
function renderOmittedEntry(item) {
  const refs = Array.isArray(item.refs) ? item.refs : [];
  const usable = refs.filter((ref) => ref && typeof ref.id === "string" && ref.id !== "");
  if (usable.length === 0) return `- ${item.key}: ${item.reason}`;
  const shown = usable.slice(0, OMITTED_REF_LIMIT);
  const entries = shown.map((ref) => (ref.kind === "node" || String(ref.id).includes(":")
    ? `read_open(${ref.id})`
    : `read_record(${ref.id})`));
  const rest = usable.length - shown.length;
  const tail = rest > 0 ? ` 等 ${usable.length} 条` : "";
  return `- ${item.key}: ${item.reason}；入口：${entries.join("、")}${tail}`;
}

/** 中英混合 Token 估算：非 ASCII（中文等）约 1.4 字符/token，ASCII 约 4 字符/token。 */
export function estimateTokens(text) {
  const s = String(text ?? "");
  if (s.length === 0) return 0;
  let nonAscii = 0;
  for (let i = 0; i < s.length; i += 1) {
    if (s.charCodeAt(i) > 0x7f) nonAscii += 1;
  }
  const ascii = s.length - nonAscii;
  return Math.ceil(nonAscii / 1.4 + ascii / 4);
}

/**
 * 信封编号（全局唯一）。
 *
 * 曾只用 `projectId|role|createdAt`（毫秒），后果是：多个 worker 在同一毫秒启动时
 * 生成同一个 ENV- 编号 → `UNIQUE constraint failed: context_envelopes.id`。该异常在
 * 适配器侧被吞掉（信封构建失败不阻断运行），于是**这些运行静默地拿不到上下文包**——
 * 实测日志累计 192 次。修法是把 runId / attemptId 与一个随机后缀一并纳入摘要：
 * 同一毫秒内的不同运行不再撞号，重复构建同一运行也不会互相污染。
 */
function envelopeIdFor(projectId, role, createdAt, { runId = null, attemptId = null } = {}) {
  const entropy = `${createdAt}|${runId ?? ""}|${attemptId ?? ""}|${Math.random().toString(36).slice(2, 10)}`;
  return "ENV-" + createHash("sha256").update(`${projectId}|${role}|${entropy}`).digest("hex").slice(0, 24);
}

/**
 * 构建并持久化一次运行的信封。
 * @returns {{ envelope: object, text: string }}
 */
export async function buildContextEnvelope(pctx, {
  projectId, role, runId = null, intentId = null, attemptId = null, budgetTokens = null, now = null,
} = {}) {
  if (!ROLES.includes(role)) throw apiError("BAD_REQUEST", `非法角色：${role}`, { role });
  const budget = Number(budgetTokens) || ROLE_BUDGETS[role];
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const project = db.prepare("SELECT id, name, status, task, description FROM projects WHERE id = ?").get(projectId);
    if (!project) throw apiError("INVALID_REFERENCE", `项目不存在：${projectId}`, { project_id: projectId });
    // Worker 运行通常只带 attemptId：在这里解析出任务，调用方不必自己查库。
    let taskIntentId = intentId;
    if (!taskIntentId && attemptId) {
      taskIntentId = db.prepare("SELECT intent_id FROM attempts WHERE project_id = ? AND id = ?")
        .get(projectId, attemptId)?.intent_id ?? null;
    }
    const scope = db.prepare(
      "SELECT id, revision, created_at FROM scope_revisions WHERE project_id = ? ORDER BY revision DESC LIMIT 1",
    ).get(projectId);
    // 需求版本：Worker 任务优先用意图建立时固定的那一版；无意图（如 Planner）
    // 用项目最新一版。历史项目没有版本行 → null，并在信封里显式说明。
    const requirement = (taskIntentId
      ? db.prepare(
        `SELECT r.* FROM intents i
           JOIN requirement_versions r ON r.id = i.requirement_version_id AND r.project_id = i.project_id
          WHERE i.project_id = ? AND i.id = ?`,
      ).get(projectId, taskIntentId)
      : null)
      ?? db.prepare("SELECT * FROM requirement_versions WHERE project_id = ? ORDER BY version DESC LIMIT 1")
        .get(projectId)
      ?? null;

    const sections = [];
    sections.push({
      key: "scope",
      priority: PRIORITY.scope,
      text: [
        `项目：${project.name}（${project.id}，状态 ${project.status}）`,
        `目标：${project.task || project.description || "（未填写，需 Planner 从材料确认）"}`,
        `授权范围版本：${scope ? `${scope.id}（v${scope.revision}）` : "（无范围版本）"}`,
      ].join("\n"),
    });
    if (requirement) {
      sections.push({
        key: "requirement",
        priority: PRIORITY.requirement,
        text: [
          `需求版本：${requirement.id}（v${requirement.version}，sha256 ${String(requirement.content_sha256).slice(0, 12)}）`,
          `目标：${requirement.goal || "（未填写）"}`,
          `范围与约束：${requirement.scope || "（未填写）"}`,
          `交付与验收：${requirement.deliverables || "（未填写）"}`,
        ].join("\n"),
        refs: [{ kind: "requirement", id: requirement.id }],
      });
    }

    // 战局树（PTT，PentestGPT §3.2）：整场交战压成一棵有界树——目标 → 意图 → 产出。
    // 内部节点只给状态与编号、叶子给一行摘要；超出份额自动降级（塌叶子→塌已完成→只留
    // 计数），绝不静默超预算。这是 planner/worker 看「现在打到哪儿」的主视图。
    // 空项目（无目标且无意图）不推这一段：那是纯噪声，还占预算。
    try {
      const ptt = makeTaskTree(db, {
        projectId,
        budgetTokens: Math.max(150, Math.floor(budget * PTT_BUDGET_RATIO)),
      });
      if (ptt.counts.intents > 0 || ptt.counts.goals > 0) {
        sections.push({
          key: "ptt",
          priority: PRIORITY.ptt,
          text: ptt.text,
          // 指针必须是**可解引用**的：此前这里是 `{ kind: "task_tree", counts }`，
          // 那只是计数不是指针——PTT 段一旦因预算被省略，模型没有任何入口重建它。
          // 战局树的权威入口是探索根节点（read_open root:exploration → 目标/意图分支
          // → read_children 逐层展开），与 reading.mjs 的 VIRTUAL_ROOTS 一致。
          refs: [{ kind: "node", id: "root:exploration" }],
        });
      }
    } catch {
      /* 树渲染失败不阻断信封：其余段仍是有效上下文 */
    }

    if (taskIntentId) {
      const intent = db.prepare(
        "SELECT id, question, success_criteria, status, state_version FROM intents WHERE project_id = ? AND id = ?",
      ).get(projectId, taskIntentId);
      if (intent) {
        // 意图正文**不进信封**（ARTEX 分工，agent/worker.go:386-420）：worker 的
        // 「意图 + 完成条件」由 runtime 注入 system prompt —— system 每次 run 重拼、
        // 不吃 compaction，长 run 里意图永远在场；而信封走的是 user 消息，会被压缩。
        // 同一段文字放两处还会在压缩后产生「两份不一致的意图」，故此处只留编号作
        // 交叉核对锚点，正文由 roles/plugin.mjs 的 exploration:run-context 段渲染。
        sections.push({
          key: "task",
          priority: PRIORITY.task,
          text: `当前任务：意图 ${intent.id}（v${intent.state_version}，${intent.status}）`
            + "——任务正文与完成条件见 system prompt 的【本次意图】段，此处不重复。",
        });
      }
    }

    // 直接依据：**优先放「本意图声明的依据」**，再补最近观察。
    //
    // 此前只取最近 8 条（ORDER BY created_seq DESC），与当前意图无关：worker 领到
    // 「打 /task/auth.php」的意图，拿到的依据可能全是另一个资产的最新产出（实测
    // PRJ-0011 覆盖率 8/211 = 3.8%，且与意图零关联）。而 planner 在提交计划时已经
    // 写了 basis_refs（PRJ-0011：75 条意图声明、引用 238 条观察 + 24 条汇报）——
    // 那才是「这条意图需要哪些信息」的显式答案。
    //
    // 现在：锚定的观察排前面（按 planner 声明顺序），剩余名额用最近观察补齐；
    // 非观察类锚点（WR-/CAP-/V-…）不进 basis 段——它们在 system 的锚点块里，
    // 避免同一份内容两处出现。
    const BASIS_LIMIT = 8;
    const observations = [];
    const seen = new Set();
    let anchoredCount = 0;
    if (taskIntentId) {
      const anchors = db.prepare("SELECT basis_refs FROM intents WHERE project_id = ? AND id = ?")
        .get(projectId, taskIntentId);
      let anchorIds = [];
      try { anchorIds = JSON.parse(anchors?.basis_refs ?? "[]"); } catch { anchorIds = []; }
      const obsAnchorIds = (Array.isArray(anchorIds) ? anchorIds : [])
        .filter((id) => typeof id === "string" && /^O-/.test(id));
      for (const id of obsAnchorIds.slice(0, BASIS_LIMIT)) {
        const row = db.prepare("SELECT id, statement FROM observations WHERE project_id = ? AND id = ?")
          .get(projectId, id);
        if (!row || seen.has(row.id)) continue;
        seen.add(row.id);
        observations.push(row);
        anchoredCount += 1;
      }
    }
    if (observations.length < BASIS_LIMIT) {
      const recent = db.prepare(
        `SELECT id, statement FROM observations WHERE project_id = ?
          ORDER BY created_seq DESC LIMIT ?`,
      ).all(projectId, BASIS_LIMIT * 2);
      for (const row of recent) {
        if (observations.length >= BASIS_LIMIT) break;
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        observations.push(row);
      }
    }
    if (observations.length > 0) {
      sections.push({
        key: "basis",
        priority: PRIORITY.basis,
        text: `观察依据（${anchoredCount > 0 ? `前 ${anchoredCount} 条为本意图声明的依据，其余为最近观察` : "最近观察"}；按需用 read_record 取全文）：\n`
          + observations.map((row) => `- ${row.id}: ${String(row.statement).slice(0, 160)}`).join("\n"),
        refs: observations.map((row) => ({ kind: "observation", id: row.id })),
      });
    }

    // 最新必要变化：待处理用户消息（含增量边界）。
    const messages = db.prepare(
      `SELECT id, content, status, created_seq FROM messages
        WHERE project_id = ? AND direction = 'user' ORDER BY created_seq DESC LIMIT 5`,
    ).all(projectId);
    if (messages.length > 0) {
      sections.push({
        key: "changes",
        priority: PRIORITY.changes,
        text: `最近用户消息（边界 seq=${messages[0].created_seq}）：\n${messages
          .slice()
          .reverse()
          .map((row) => `- ${row.id}${row.status === "handled" ? "（已处理）" : ""}: ${String(row.content).slice(0, 200)}`)
          .join("\n")}`,
        refs: messages.map((row) => ({ kind: "message", id: row.id })),
      });
    }

    // 覆盖缺口（只给 planner）：**从未被任何意图锚定**的有效资产。
    //
    // 为什么只给 planner：判断「还差哪些面没碰」是规划职责；worker 拿到这份清单会
    // 越界去挑活（它只该做领到的那一条）。
    // 真实数据（PRJ-0011）：54 个有效资产里 41 个从未被任何意图锚定——此前 planner
    // 完全看不到这件事，只能从 PTT 的意图文本里猜。
    if (role === "planner") {
      try {
        const gaps = listUnanchoredAssets(db, { projectId, limit: 8 });
        if (gaps.total > 0) {
          sections.push({
            key: "gaps",
            priority: PRIORITY.gaps,
            text: `覆盖缺口：${gaps.total} 个资产从未被任何意图锚定`
              + "（规划时优先考虑，或显式搁置并写明原因）\n"
              + gaps.items.map((item) => `- ${item.id}（${item.asset_type}）${item.title}`).join("\n")
              + (gaps.omitted > 0 ? `\n- …另有 ${gaps.omitted} 个未列出（read_asset_tree 查看全树）` : ""),
            refs: gaps.items.map((item) => ({ kind: "asset", id: item.id })),
          });
        }
      } catch {
        /* 缺口统计失败不阻断信封 */
      }
    }

    // 阅读入口（不展开内容；小规模项目提示 worker 可跳过读树直接探测，省 1 轮往返）。
    const assetCountRow = db.prepare(
      "SELECT COUNT(*) AS c FROM assets WHERE project_id = ? AND merged_into IS NULL",
    ).get(projectId);
    const assetCount = assetCountRow?.c ?? 0;
    const fastHint = role === "worker" && assetCount <= 10
      ? `（当前资产较少仅 ${assetCount} 个：若目标地址已明确，可直接探测，无需先调 read_asset_tree）`
      : "";
    sections.push({
      key: "reading",
      priority: PRIORITY.reading,
      text: `阅读入口：read_open / read_children / read_search / read_follow / read_parent / read_evidence_slice；书签 bookmark_read。${fastHint}`,
    });

    // 预算裁剪：按优先级从低到高丢弃，记录省略原因与保留 ID。
    const omitted = [];
    const kept = [];
    let used = 0;
    for (const section of sections.slice().sort((a, b) => b.priority - a.priority)) {
      const cost = estimateTokens(section.text);
      if (used + cost <= budget) {
        kept.push(section);
        used += cost;
      } else {
        omitted.push({
          key: section.key,
          reason: "budget_exceeded",
          tokens: cost,
          refs: section.refs ?? [],
        });
      }
    }
    kept.sort((a, b) => b.priority - a.priority);

    const ts = now || new Date().toISOString();
    const id = envelopeIdFor(projectId, role, ts, { runId, attemptId });
    db.prepare(
      `INSERT INTO context_envelopes (id, project_id, role, run_id, requirement_version_id,
         budget_tokens, used_tokens, sections, omitted, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id, projectId, role, runId, requirement?.id ?? null,
      budget, used, JSON.stringify(kept.map(({ priority, ...rest }) => rest)), JSON.stringify(omitted), ts,
    );

    const text = [
      `# 上下文包 ${id}（角色 ${role}，预算 ${budget} tokens，已用 ${used}）`,
      ...kept.map((section) => `## ${section.key}\n${section.text}`),
      omitted.length > 0
        ? `## 已省略（按下面的入口按需读取，不是丢弃）\n${omitted.map(renderOmittedEntry).join("\n")}`
        : "",
    ].filter(Boolean).join("\n\n");

    return {
      envelope: {
        id, project_id: projectId, role, run_id: runId,
        requirement_version_id: requirement?.id ?? null,
        budget_tokens: budget, used_tokens: used, sections: kept, omitted, created_at: ts,
      },
      text,
    };
  });
}

export async function readContextEnvelope(pctx, { envelopeId } = {}) {
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const row = db.prepare("SELECT * FROM context_envelopes WHERE id = ?").get(envelopeId);
    if (!row) return undefined;
    return {
      id: row.id,
      project_id: row.project_id,
      role: row.role,
      run_id: row.run_id,
      requirement_version_id: row.requirement_version_id ?? null,
      budget_tokens: row.budget_tokens,
      used_tokens: row.used_tokens,
      sections: JSON.parse(row.sections),
      omitted: JSON.parse(row.omitted),
      created_at: row.created_at,
    };
  });
}
