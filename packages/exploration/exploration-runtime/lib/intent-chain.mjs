/**
 * 任务链读模型：一个意图（任务）的「交接 → Worker 接收 → 阶段交付 → 复核结果」。
 *
 * 为什么需要服务端组装（而不是前端拿 feed 硬拼）：
 *   - feed 是投影派生物，只带引用编号，且分页有界——跨页/重启后拼不全；
 *   - 真正稳定的关联在业务表：orchestration_actions.payload.intent_id（交接）、
 *     attempts.intent_id（接收）、submissions.attempt_id（交付，迁移 0025）、
 *     verification_jobs.subject_id ∈ 本次提交创建的记录（复核）。
 *
 * 只读：不改任何业务表；运行轨迹通过 adapter.inspect 读原生会话转录（最多 200 条/次）。
 * 每次运行的事件读取失败按单条降级（events_error），不拖垮整条任务链。
 */
import { apiError } from "@deepseek-ai/exploration-domain/lib/errors.mjs";

const MAX_RUNS = 20;
const MAX_EVENTS = 200;
const MAX_JOBS = 50;
const MAX_ACTIONS = 500;
const MAX_SUBJECTS = 500;

const STAGE_ORDER = { handoff: 0, receive: 1, delivery: 2, verification: 3 };

function parseJson(text, fallback) {
  if (text === undefined || text === null || text === "") return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

function truncate(value, max) {
  const text = String(value ?? "");
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * 读一个任务的任务链快照。
 * @param {{ ready: Promise<unknown>, adapter: { inspect: (runId: string) => Promise<unknown> } }} service
 * @param {{ projectId: string, intentId: string, includeEvents?: boolean }} input
 * @returns {Promise<{ chain: object }>}
 */
export async function readIntentChain(service, { projectId, intentId, includeEvents = true } = {}) {
  if (!projectId) throw apiError("BAD_REQUEST", "任务链需要 project 参数");
  if (!intentId) throw apiError("BAD_REQUEST", "任务链需要 intent 编号");
  const store = await service.ready;

  const snapshot = await store.runSerial((db) => {
    const intent = db
      .prepare("SELECT * FROM intents WHERE project_id = ? AND id = ?")
      .get(projectId, intentId);
    if (!intent) {
      throw apiError("INVALID_REFERENCE", `意图不存在或不属于该项目：${intentId}`);
    }
    const requirement = intent.requirement_version_id
      ? db.prepare("SELECT * FROM requirement_versions WHERE project_id = ? AND id = ?")
        .get(projectId, intent.requirement_version_id) ?? null
      : null;

    const attempts = db
      .prepare("SELECT * FROM attempts WHERE project_id = ? AND intent_id = ? ORDER BY created_seq, id")
      .all(projectId, intentId);
    const attemptIds = attempts.map((row) => row.id);
    const placeholders = (n) => Array.from({ length: n }, () => "?").join(",");

    /* 交接：协调决定 + 动作（动作载荷里的 intent_id 是稳定关联）。 */
    const actionRows = db.prepare(
      `SELECT oa.id AS action_id, oa.decision_id, oa.action_kind, oa.idempotency_key, oa.payload,
              oa.status AS action_status, oa.result AS action_result, oa.created_at AS action_at,
              od.rationale, od.created_by, od.created_at AS decision_at
         FROM orchestration_actions oa
         JOIN orchestration_decisions od ON od.id = oa.decision_id AND od.project_id = oa.project_id
        WHERE oa.project_id = ?
        ORDER BY oa.created_seq DESC, oa.id DESC
        LIMIT ${MAX_ACTIONS}`,
    ).all(projectId);
    const decisionsById = new Map();
    for (const row of actionRows) {
      const payload = parseJson(row.payload, {});
      if (payload.intent_id !== intentId) continue;
      let decision = decisionsById.get(row.decision_id);
      if (!decision) {
        decision = {
          id: row.decision_id,
          rationale: row.rationale,
          created_by: row.created_by,
          created_at: row.decision_at,
          actions: [],
        };
        decisionsById.set(row.decision_id, decision);
      }
      decision.actions.push({
        id: row.action_id,
        kind: row.action_kind,
        idempotency_key: row.idempotency_key,
        status: row.action_status,
        result: row.action_result,
        created_at: row.action_at,
        payload: {
          intent_id: payload.intent_id ?? null,
          worker_id: payload.worker_id ?? null,
          assignment_id: payload.assignment_id ?? null,
          lease_ttl_ms: payload.lease_ttl_ms ?? null,
        },
      });
    }
    const decisions = [...decisionsById.values()];

    /* 交付：提交回执（迁移 0025 起带 attempt_id）→ 该提交创建的记录。 */
    const submissions = attemptIds.length === 0 ? [] : db
      .prepare(
        `SELECT id, submitter_id, attempt_id, commit_seq, receipt, created_at
           FROM submissions WHERE project_id = ? AND attempt_id IN (${placeholders(attemptIds.length)})
          ORDER BY commit_seq, id`,
      )
      .all(projectId, ...attemptIds)
      .map((row) => {
        const receipt = parseJson(row.receipt, {});
        return {
          id: row.id,
          submitter_id: row.submitter_id,
          attempt_id: row.attempt_id,
          commit_seq: row.commit_seq,
          created_at: row.created_at,
          record_ids: [...new Set(Object.values(receipt.ids ?? {}))],
        };
      });
    const commitSeqs = [...new Set(submissions.map((row) => row.commit_seq))];
    const attemptIdByCommit = new Map(submissions.map((row) => [row.commit_seq, row.attempt_id]));
    const observations = commitSeqs.length === 0 ? [] : db
      .prepare(
        `SELECT id, capture_id, statement, created_at, created_by, created_seq
           FROM observations WHERE project_id = ? AND created_seq IN (${placeholders(commitSeqs.length)})
          ORDER BY created_seq, id`,
      )
      .all(projectId, ...commitSeqs)
      .map((row) => ({
        ...row,
        attempt_id: attemptIdByCommit.get(row.created_seq) ?? null,
        statement: truncate(row.statement, 300),
      }));
    const captures = attemptIds.length === 0 ? [] : db
      .prepare(
        `SELECT id, attempt_id, method, request_url_exact, observed_at, recorded_at, integrity_status
           FROM captures WHERE project_id = ? AND attempt_id IN (${placeholders(attemptIds.length)})
          ORDER BY created_seq, id`,
      )
      .all(projectId, ...attemptIds);
    const extractions = attemptIds.length === 0 ? [] : db
      .prepare(
        `SELECT id, attempt_id, run_id, extractor_name, extractor_version, item_count,
                category_counts_json, status, created_at
           FROM extraction_batches WHERE project_id = ? AND attempt_id IN (${placeholders(attemptIds.length)})
          ORDER BY created_seq, id`,
      )
      .all(projectId, ...attemptIds)
      .map((row) => ({ ...row, category_counts: parseJson(row.category_counts_json, {}) }));
    const toolCalls = attemptIds.length === 0 ? [] : db
      .prepare(
        `SELECT id, attempt_id, tool_name, status, started_at, ended_at, error
           FROM tool_calls WHERE project_id = ? AND attempt_id IN (${placeholders(attemptIds.length)})
          ORDER BY created_seq, id`,
      )
      .all(projectId, ...attemptIds);
    const reports = db
      .prepare(
        `SELECT id, attempt_id, kind, actual_outcome, execution_status, handling_status, created_at
           FROM worker_reports WHERE project_id = ? AND intent_id = ?
          ORDER BY created_seq, id`,
      )
      .all(projectId, intentId)
      .map((row) => ({ ...row, actual_outcome: truncate(row.actual_outcome, 300) }));

    /* 接收：Worker 运行（driver 以 work_ref=`attempt:<id>` 建立稳定关联）。 */
    const runRefs = attemptIds.map((id) => `attempt:${id}`);
    const runs = runRefs.length === 0 ? [] : db
      .prepare(
        `SELECT id, role, actor_id, work_ref, status, native_session_id, started_at, ended_at,
                end_reason, created_at
           FROM agent_runs WHERE project_id = ? AND work_ref IN (${placeholders(runRefs.length)})
          ORDER BY created_seq, id`,
      )
      .all(projectId, ...runRefs);
    // 本次运行实际注入的需求版本（上下文包落库列），用于核对「任务卡版本 = Worker 收到版本」。
    const runIds = runs.map((row) => row.id);
    const envelopes = runIds.length === 0 ? [] : db
      .prepare(
        `SELECT id, run_id, role, requirement_version_id, used_tokens, budget_tokens
           FROM context_envelopes WHERE project_id = ? AND run_id IN (${placeholders(runIds.length)})
          ORDER BY created_at, id`,
      )
      .all(projectId, ...runIds);

    /* 复核：验证任务的 subject 是判断对象；本次提交创建的记录即候选 subject。 */
    const subjectIds = [...new Set([
      ...submissions.flatMap((row) => row.record_ids),
      ...observations.map((row) => row.id),
      ...captures.map((row) => row.id),
      ...extractions.map((row) => row.id),
    ])].slice(0, MAX_SUBJECTS);
    const jobs = subjectIds.length === 0 ? [] : db
      .prepare(
        `SELECT id, subject_id, subject_kind, policy_id, policy_version, status,
                evidence_manifest_id, requested_by, created_at
           FROM verification_jobs WHERE project_id = ? AND subject_id IN (${placeholders(subjectIds.length)})
          ORDER BY created_seq, id LIMIT ${MAX_JOBS}`,
      )
      .all(projectId, ...subjectIds);
    const jobIds = jobs.map((row) => row.id);
    const results = jobIds.length === 0 ? [] : db
      .prepare(
        `SELECT id, job_id, subject_id, outcome, applied, checks, limitations,
                supporting_refs, opposing_refs, verifier_kind, reviewed_evidence_revision, created_at
           FROM verification_results WHERE project_id = ? AND job_id IN (${placeholders(jobIds.length)})
          ORDER BY created_seq, id`,
      )
      .all(projectId, ...jobIds)
      .map((row) => ({
        ...row,
        checks: parseJson(row.checks, []),
        supporting_refs: parseJson(row.supporting_refs, []),
        opposing_refs: parseJson(row.opposing_refs, []),
      }));

    return {
      intent: {
        ...intent,
        deliverables: parseJson(intent.deliverables, []),
        target_asset_ids: parseJson(intent.target_asset_ids, []),
        basis_refs: parseJson(intent.basis_refs, []),
        prerequisite_refs: parseJson(intent.prerequisite_refs, []),
      },
      requirement,
      attempts,
      decisions,
      submissions,
      observations,
      captures,
      extractions,
      toolCalls,
      reports,
      runs,
      envelopes,
      jobs,
      results,
    };
  });

  /* 完整执行轨迹：逐运行读原生会话事件（单条失败降级）。 */
  const eventsByRun = new Map();
  const runErrors = new Map();
  if (includeEvents) {
    for (const run of snapshot.runs.slice(0, MAX_RUNS)) {
      try {
        const detail = await service.adapter.inspect(run.id);
        eventsByRun.set(run.id, (detail?.events ?? []).slice(-MAX_EVENTS).map((event) => ({
          seq: event.seq,
          type: event.type,
          data: event.data ?? {},
        })));
      } catch (error) {
        runErrors.set(run.id, truncate(error?.message ?? String(error), 200));
      }
    }
  }

  const runsByRef = new Map();
  const envelopeByRun = new Map(snapshot.envelopes.map((row) => [row.run_id, row]));
  for (const run of snapshot.runs) {
    const list = runsByRef.get(run.work_ref) ?? [];
    list.push({
      ...run,
      envelope: envelopeByRun.get(run.id) ?? null,
      event_count: eventsByRun.get(run.id)?.length ?? 0,
      events: eventsByRun.get(run.id) ?? [],
      ...(runErrors.has(run.id) ? { events_error: runErrors.get(run.id) } : {}),
    });
    runsByRef.set(run.work_ref, list);
  }

  const attempts = snapshot.attempts.map((attempt) => ({
    id: attempt.id,
    intent_id: attempt.intent_id,
    requirement_version_id: snapshot.intent.requirement_version_id ?? null,
    assignment_id: attempt.assignment_id,
    worker_id: attempt.worker_id,
    status: attempt.status,
    fencing_token: attempt.fencing_token,
    lease_expires_at: attempt.lease_expires_at,
    recovery_note: attempt.recovery_note,
    created_at: attempt.created_at,
    runs: runsByRef.get(`attempt:${attempt.id}`) ?? [],
    deliverables: {
      submissions: snapshot.submissions.filter((row) => row.attempt_id === attempt.id),
      observations: snapshot.observations.filter((row) => row.attempt_id === attempt.id),
      captures: snapshot.captures.filter((row) => row.attempt_id === attempt.id),
      extractions: snapshot.extractions.filter((row) => row.attempt_id === attempt.id),
      reports: snapshot.reports.filter((row) => row.attempt_id === attempt.id),
    },
    tool_calls: snapshot.toolCalls.filter((row) => row.attempt_id === attempt.id),
  }));

  const resultsByJob = new Map(snapshot.results.map((row) => [row.job_id, row]));
  const verification = snapshot.jobs.map((job) => ({ job, result: resultsByJob.get(job.id) ?? null }));

  /* 紧凑时间线：同一时刻按阶段顺序稳定排序。 */
  const timeline = [];
  for (const decision of snapshot.decisions) {
    timeline.push({
      stage: "handoff",
      at: decision.created_at,
      label: `协调决定：${truncate(decision.rationale, 120) || "（无理由记录）"}`,
      refs: [decision.id, ...decision.actions.map((action) => action.id)],
    });
  }
  for (const attempt of snapshot.attempts) {
    timeline.push({
      stage: "receive",
      at: attempt.created_at,
      label: `${attempt.worker_id} 接收任务（${attempt.status}）`,
      refs: [attempt.id],
    });
  }
  for (const submission of snapshot.submissions) {
    timeline.push({
      stage: "delivery",
      at: submission.created_at,
      label: `提交 ${submission.record_ids.length} 项记录`,
      refs: [submission.id, ...submission.record_ids.slice(0, 8)],
    });
  }
  for (const row of snapshot.reports) {
    timeline.push({
      stage: "delivery",
      at: row.created_at,
      label: `Worker 汇报（${row.kind}）：${row.actual_outcome || "（无摘要）"}`,
      refs: [row.id],
    });
  }
  for (const entry of verification) {
    timeline.push({
      stage: "verification",
      at: entry.job.created_at,
      label: `复核任务 ${entry.job.status}（${entry.job.subject_kind}）`,
      refs: [entry.job.id],
    });
    if (entry.result) {
      timeline.push({
        stage: "verification",
        at: entry.result.created_at,
        label: `复核结果：${entry.result.outcome}${entry.result.applied === 1 ? "（已应用）" : ""}`,
        refs: [entry.result.id, entry.job.id],
      });
    }
  }
  timeline.sort((a, b) => (a.at === b.at
    ? STAGE_ORDER[a.stage] - STAGE_ORDER[b.stage]
    : (a.at < b.at ? -1 : 1)));

  return {
    chain: {
      intent: snapshot.intent,
      requirement: snapshot.requirement,
      handoff: { decisions: snapshot.decisions },
      attempts,
      verification,
      timeline,
      counts: {
        handoff: snapshot.decisions.length,
        attempts: attempts.length,
        deliveries: snapshot.submissions.length + snapshot.reports.length,
        verifications: verification.length,
      },
    },
  };
}
