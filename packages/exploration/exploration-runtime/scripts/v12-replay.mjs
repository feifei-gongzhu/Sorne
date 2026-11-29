/**
 * v1.2 固定数据回放：建项四字段 → 两个 Worker 接收/交付 → 复核，全程无群消息。
 *
 * 与真实运行的差别：模型由固定脚本桩驱动，数据可重复；用于核对「任务卡需求版本
 * = Worker 上下文实际收到版本」以及两条 Worker 链的结构完整性。
 *
 * 用法：node packages/exploration/exploration-runtime/scripts/v12-replay.mjs
 * 产物：port/docs/v12-replay-evidence.json
 */
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileSync } from 'node:fs';

import { boot } from '@deepseek-ai/dsh-app-boot';
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm';
import { createUserMessage } from '@deepseek-ai/exploration-domain/lib/store/messages.mjs';
import { listIntents } from '@deepseek-ai/exploration-domain/lib/store/intents.mjs';
import { storeBlob, registerCapture } from '@deepseek-ai/exploration-domain/lib/store/evidence.mjs';
import { projectFeed } from '@deepseek-ai/exploration-domain/lib/store/feed.mjs';
import { handleExplorationRequest } from '../lib/http.mjs';
import { readIntentChain } from '../lib/intent-chain.mjs';
import { makeTempDir, removeTempDir } from '../test/helpers.mjs';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const PROOF_CONFIG = join(ROOT, 'packages/exploration/exploration-runtime/test/profile/proof.patch.yml');

class StubAdapter extends LlmAdapter {
  constructor() { super(); this.queue = []; }
  push(...entries) { this.queue.push(...entries); }
  async resolveModel(provider, model) { return { provider, id: model, name: model }; }
  async *stream() {
    const entry = this.queue.shift();
    if (entry === undefined) throw new Error('StubAdapter: script exhausted');
    for (const chunk of entry) yield chunk;
  }
}
function text(value) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    ...Array.from(value, (char) => ({ type: 'text-delta', index: 0, text: char })),
    { type: 'block-end', index: 0, block: { type: 'text', text: value } },
    { type: 'finish', reason: { kind: 'stop' } },
  ];
}
function toolCall(id, name, args) {
  const callId = ToolCallId(id); const json = JSON.stringify(args);
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: callId, name, argumentsDelta: json.slice(0, 4) },
    { type: 'tool-call-delta', index: 0, id: callId, name, argumentsDelta: json.slice(4) },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name, arguments: json } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ];
}
function waitForIdle(ctx, agent) {
  if (agent.status === 'idle') return Promise.resolve();
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') { dispose(); resolve(); }
    });
  });
}

const home = makeTempDir('exploration-v12-replay-home-');
const cwd = makeTempDir('exploration-v12-replay-cwd-');
process.env.DSH_HOME = home;

const ctx = await boot('exploration-v12-replay', PROOF_CONFIG, [], (hostCtx) => {
  hostCtx.provide('profileContext', { name: 'exploration-v12-replay', dir: join(home, 'profiles', 'exploration-v12-replay'), home, cwd: process.cwd() });
});

try {
  const service = ctx.exploration;
  const adapter = service.adapter;
  const stub = new StubAdapter();
  ctx.llm.registerAdapter(['stub'], stub);
  const store = await service.ready;

  const created = await service.domain.createProject({
    actor: 'replay-1',
    name: 'v1.2 固定回放',
    requirement: {
      goal: '梳理登录接口与 CSRF 条件',
      scope: '仅本地固定材料',
      deliverables: '接口清单、CSRF 结论与证据',
    },
    scopeRules: { deny: [] },
  });
  const project = created.project;
  const requirement = created.requirement;
  for (const role of ['planner', 'orchestrator', 'worker', 'verifier']) {
    await adapter.setModelBinding(role, { provider: 'stub', model: 'stub-replay' }, project.id);
  }
  const userMessage = await createUserMessage(service.pctx, {
    projectId: project.id, actor: 'user', content: '梳理登录接口与 CSRF 条件',
  });

  /* 1. 计划：两个意图 */
  stub.push(toolCall('replay-plan', 'submit_plan', {
    plan_revision: 'r1',
    rationale: '拆成接口清单与 CSRF 两个方向',
    intents: [
      { op: 'create', local_ref: 'i1', question: '登录调用了哪些接口', kind: 'collect', success_criteria: '接口清单' },
      { op: 'create', local_ref: 'i2', question: '登录是否要求 CSRF', kind: 'investigate', success_criteria: 'CSRF 结论与证据' },
    ],
  }));
  stub.push(text('计划已提交'));
  const planner = await adapter.start({
    commandId: 'replay-cmd-plan', role: 'planner', projectId: project.id, cwd, actor: 'planner-1', opening: '提交计划',
  });
  await waitForIdle(ctx, planner.agent);
  const listed = await listIntents(service.pctx, { projectId: project.id });
  const intents = listed.intents ?? listed;
  if (intents.length !== 2) throw new Error(`应有 2 个意图：${JSON.stringify(intents)}`);

  /* 2. 一次决定派发两个 Worker */
  stub.push(toolCall('replay-decision', 'submit_decision', {
    rationale: '两个方向并行，分别交给两个 Worker',
    source_message_id: userMessage.message.id,
    actions: [
      { action_kind: 'assign_execution', idempotency_key: 'replay-assign-1', payload: { intent_id: intents[0].id, worker_id: 'worker-1' } },
      { action_kind: 'assign_execution', idempotency_key: 'replay-assign-2', payload: { intent_id: intents[1].id, worker_id: 'worker-2' } },
    ],
  }));
  stub.push(text('已派发'));
  const orchestrator = await adapter.start({
    commandId: 'replay-cmd-decision', role: 'orchestrator', projectId: project.id, cwd, actor: 'orchestrator-1', opening: '派发两个意图',
  });
  await waitForIdle(ctx, orchestrator.agent);
  const attempts = await store.runSerial((db) => db
    .prepare('SELECT id, intent_id, worker_id, fencing_token FROM attempts WHERE project_id = ? ORDER BY created_seq')
    .all(project.id));
  if (attempts.length !== 2) throw new Error(`应有 2 个 Attempt：${JSON.stringify(attempts)}`);

  /* 固定材料：每个 Attempt 登记一份原始证据（自动复核的前提，§8.3） */
  const captures = [];
  for (const [index, attempt] of attempts.entries()) {
    const blob = await storeBlob(service.pctx, {
      projectId: project.id,
      bytes: Buffer.from(`replay evidence ${index + 1}\n`),
      representation: 'raw_body',
      sourceKind: 'tool_gateway',
      actor: attempt.worker_id,
    });
    const capture = await registerCapture(service.pctx, {
      project_id: project.id,
      tool_call_id: `replay-capture-${attempt.id}`,
      request_url_exact: `http://mock.local/api/login?worker=${index + 1}`,
      method: 'POST',
      response_body_blob: blob.blob_id ?? blob.id,
      source_kind: 'tool_gateway',
      attempt_id: attempt.id,
    }, { actor: attempt.worker_id });
    captures.push(capture.capture_id);
  }

  /* 3. 两个 Worker 各自交付（Worker-1 额外提出可复核假设） */
  stub.push(toolCall('replay-find-1', 'submit_findings', {
    note: '接口清单',
    append_observation: { statement: '登录表单提交到 /api/login', conditions: ['读取登录页'] },
    propose_hypothesis: { statement: '登录接口要求 CSRF Token', conditions: ['读取登录页'] },
  }));
  stub.push(text('已提交'));
  const worker1 = await adapter.start({
    commandId: 'replay-cmd-w1', role: 'worker', projectId: project.id, cwd, actor: 'worker-1',
    attemptId: attempts[0].id, fencingToken: attempts[0].fencing_token, opening: `执行意图 ${attempts[0].intent_id}`,
  });
  await waitForIdle(ctx, worker1.agent);

  stub.push(toolCall('replay-find-2', 'submit_findings', {
    note: 'CSRF 结论',
    append_observation: { statement: '登录接口要求 CSRF Token', conditions: ['读取登录页脚本'] },
    propose_hypothesis: { statement: '缺少 CSRF Token 会被拒绝', conditions: ['已读登录页'] },
  }));
  stub.push(text('已提交'));
  const worker2 = await adapter.start({
    commandId: 'replay-cmd-w2', role: 'worker', projectId: project.id, cwd, actor: 'worker-2',
    attemptId: attempts[1].id, fencingToken: attempts[1].fencing_token, opening: `执行意图 ${attempts[1].intent_id}`,
  });
  await waitForIdle(ctx, worker2.agent);

  /* 4. 复核：Worker 提交判断时自动入队；Verifier 逐任务提交结果 */
  const jobs = await store.runSerial((db) => db
    .prepare("SELECT id, subject_id FROM verification_jobs WHERE project_id = ? AND status = 'pending' ORDER BY created_seq")
    .all(project.id));
  if (jobs.length < 2) throw new Error(`两个 Worker 的判断应各有复核任务：${JSON.stringify(jobs)}`);
  for (const job of jobs) {
    stub.push(toolCall(`replay-ver-${job.id}`, 'submit_result', {
      job_id: job.id, outcome: 'supported',
      checks: [{ name: 'evidence_reviewed', passed: true }],
      limitations: '固定材料回放',
    }));
    stub.push(text('复核完成'));
    const verifier = await adapter.start({
      commandId: `replay-cmd-ver-${job.id}`, role: 'verifier', projectId: project.id, cwd,
      actor: 'verifier-1', opening: `复核 ${job.id}`,
    });
    await waitForIdle(ctx, verifier.agent);
  }

  /* 5. 主群投影 + 读模型 */
  await projectFeed(service.pctx, { projectId: project.id, limit: 1000 });
  const feedResponse = await handleExplorationRequest({
    service, api: service.api, method: 'GET',
    pathname: `/api/exploration/projects/${project.id}/feed`,
    query: new URLSearchParams({ limit: '200' }),
  });
  const feedEntries = feedResponse.body.entries;
  const workerObservations = feedEntries.filter((entry) => entry.kind === 'observation.appended' && entry.author_role === 'worker');
  const chains = [];
  for (const intent of intents) {
    const { chain } = await readIntentChain(service, { projectId: project.id, intentId: intent.id });
    chains.push(chain);
  }

  /* 6. 断言 */
  const checks = {
    requirement_created: Boolean(requirement?.id),
    two_intents: intents.length === 2,
    two_attempts: attempts.length === 2,
    two_worker_observations: workerObservations.length === 2,
    actors: workerObservations.map((entry) => entry.author_actor_id).sort(),
    feed_requirement_match: workerObservations.every((entry) => entry.intent?.requirement_version_id === requirement.id),
    chain_requirement_match: chains.every((chain) => chain.intent.requirement_version_id === requirement.id),
    received_requirement_match: chains.every((chain) =>
      chain.attempts.every((attempt) => attempt.runs.every((run) => run.envelope?.requirement_version_id === requirement.id))),
    run_events_present: chains.every((chain) => chain.attempts.every((attempt) => attempt.runs.some((run) => run.event_count > 0))),
    deliveries_present: chains.every((chain) => chain.attempts.every((attempt) => attempt.deliverables.observations.length === 1)),
    verification_linked: chains.every((chain) => chain.verification.some((entry) => entry.result?.outcome === 'supported')),
  };
  const pass = [
    checks.requirement_created, checks.two_intents, checks.two_attempts, checks.two_worker_observations,
    checks.feed_requirement_match, checks.chain_requirement_match, checks.received_requirement_match,
    checks.run_events_present, checks.deliveries_present, checks.verification_linked,
    checks.actors.length === 2 && checks.actors[0] === 'worker-1' && checks.actors[1] === 'worker-2',
  ].every(Boolean);

  const evidence = {
    generated_at: new Date().toISOString(),
    mode: 'fixed-replay',
    pass,
    project: { id: project.id, name: project.name },
    requirement,
    checks,
    feed: feedEntries.map((entry) => ({
      kind: entry.kind,
      author_role: entry.author_role,
      author_actor_id: entry.author_actor_id,
      intent_id: entry.intent?.id ?? null,
      intent_question: entry.intent?.question ?? null,
      requirement_version_id: entry.intent?.requirement_version_id ?? null,
      attempt_worker: entry.attempt?.worker_id ?? null,
      statement: entry.payload?.statement ?? entry.payload?.outcome ?? null,
      occurred_at: entry.occurred_at,
    })),
    chains: chains.map((chain) => ({
      intent: chain.intent.id,
      question: chain.intent.question,
      requirement_version_id: chain.intent.requirement_version_id,
      attempts: chain.attempts.map((attempt) => ({
        id: attempt.id,
        worker: attempt.worker_id,
        status: attempt.status,
        run_events: attempt.runs.reduce((sum, run) => sum + run.event_count, 0),
        requirement_received: attempt.runs[0]?.envelope?.requirement_version_id ?? null,
        observations: attempt.deliverables.observations.map((row) => row.statement),
      })),
      verification: chain.verification.map((entry) => ({
        job: entry.job.id, status: entry.job.status, subject: entry.job.subject_id,
        outcome: entry.result?.outcome ?? null, applied: entry.result?.applied ?? null,
      })),
      counts: chain.counts,
      timeline: chain.timeline.map((entry) => `${entry.stage}:${entry.label}`),
    })),
  };
  const outPath = join(ROOT, 'port/docs/v12-replay-evidence.json');
  writeFileSync(outPath, JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ pass, checks, outPath }, null, 2));
  if (!pass) process.exitCode = 1;
} finally {
  await ctx.fiber.dispose();
  removeTempDir(home);
  removeTempDir(cwd);
}
