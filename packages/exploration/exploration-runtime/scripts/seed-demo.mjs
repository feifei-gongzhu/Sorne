/**
 * 演示数据：用桩模型在指定 DSH_HOME 里真实跑一遍「目标 → 计划 → 派发 → Worker 观察」，
 * 产出真实的会话日志、agent_runs、业务记录与主群卡片。之后用同一个 DSH_HOME 启动应用，
 * 即可在界面里看到派发卡与 Worker 过程（数据来自真实运行，只是模型是脚本化的）。
 *
 * 用法：DSH_HOME=/tmp/dsh-demo node port/bench/seed-demo.mjs
 */
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { boot } from '@deepseek-ai/dsh-app-boot';
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm';
import { createUserMessage } from '@deepseek-ai/exploration-domain/lib/store/messages.mjs';
import { listIntents } from '@deepseek-ai/exploration-domain/lib/store/intents.mjs';

const PROOF = fileURLToPath(new URL('../test/profile/proof.patch.yml', import.meta.url));

class Stub extends LlmAdapter {
  constructor() { super(); this.queue = []; }
  push(...entries) { this.queue.push(...entries); }
  async resolveModel(provider, model) { return { provider, id: model, name: model }; }
  async *stream() {
    const entry = this.queue.shift();
    if (entry === undefined) throw new Error('stub exhausted');
    for (const chunk of entry) yield chunk;
  }
}

const text = (value) => [
  { type: 'block-start', index: 0, blockType: 'text' },
  ...Array.from(value, (char) => ({ type: 'text-delta', index: 0, text: char })),
  { type: 'block-end', index: 0, block: { type: 'text', text: value } },
  { type: 'usage', usage: { inputTokens: 8, outputTokens: value.length } },
  { type: 'finish', reason: { kind: 'stop' } },
];
const toolCall = (id, name, args) => {
  const callId = ToolCallId(id);
  const json = JSON.stringify(args);
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: callId, name, argumentsDelta: json.slice(0, 6) },
    { type: 'tool-call-delta', index: 0, id: callId, argumentsDelta: json.slice(6) },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name, arguments: json } },
    { type: 'usage', usage: { inputTokens: 8, outputTokens: 4 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ];
};
const waitIdle = (ctx, agent) => (agent.status === 'idle' ? Promise.resolve() : new Promise((resolve) => {
  const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
    if (subject === agent && status === 'idle') { dispose(); resolve(); }
  });
}));

const home = process.env.DSH_HOME;
if (!home) throw new Error('需要 DSH_HOME');
const ctx = await boot('exploration-demo', PROOF, [], (hostCtx) => {
  hostCtx.provide('profileContext', { name: 'exploration-demo', dir: join(home, 'profiles', 'exploration-demo'), home, cwd: process.cwd() });
});
const service = ctx.exploration;
const stub = new Stub();
ctx.llm.registerAdapter(['stub'], stub);
const { project } = await service.domain.createProject({ actor: 'user', name: '登录流程调查', scopeRules: { deny: [] } });
for (const role of ['planner', 'orchestrator', 'worker']) {
  await service.adapter.setModelBinding(role, { provider: 'stub', model: 'stub-demo' }, project.id);
}
const created = await createUserMessage(service.pctx, { projectId: project.id, actor: 'user', content: '调查登录流程中的接口调用与条件' });

stub.push(toolCall('demo-plan-1', 'submit_plan', {
  plan_revision: 'r1', rationale: '先确认登录入口与接口调用关系',
  intents: [{ op: 'create', local_ref: 'i1', question: '登录流程调用了哪些接口，条件是什么', kind: 'collect', success_criteria: '接口清单与调用条件', priority: 5 }],
}));
stub.push(text('计划已提交：先提取登录相关接口，再核对条件。'));
const planner = await service.adapter.start({ commandId: 'demo-plan', role: 'planner', projectId: project.id, cwd: home, actor: 'planner-1', opening: '项目目标：调查登录流程中的接口调用与条件' });
await waitIdle(ctx, planner.agent);

const planned = await listIntents(service.pctx, { projectId: project.id });
const intent = (planned.intents ?? planned)[0];
stub.push(toolCall('demo-dec-1', 'submit_decision', {
  rationale: '意图范围清晰，交给单个 Worker 执行', source_message_id: created.message.id,
  actions: [{ action_kind: 'assign_execution', idempotency_key: 'demo-assign-1', payload: { intent_id: intent.id, worker_id: 'worker-1' } }],
}));
stub.push(text('已派发：Worker 开始提取 app.js。'));
const orch = await service.adapter.start({ commandId: 'demo-decision', role: 'orchestrator', projectId: project.id, cwd: home, actor: 'orchestrator-1', opening: '请处理用户消息并派发' });
await waitIdle(ctx, orch.agent);

const store = await service.ready;
const attempt = await store.runSerial((db) => db.prepare('SELECT id, fencing_token FROM attempts WHERE project_id = ? AND intent_id = ?').get(project.id, intent.id));
stub.push(toolCall('demo-find-1', 'submit_findings', {
  note: '登录入口观察',
  append_observation: { statement: '登录表单提交到 /api/login，条件是需要 csrf token', conditions: ['已加载登录页'] },
}));
stub.push(text('观察已提交：/api/login 需要 csrf token。'));
const worker = await service.adapter.start({
  commandId: 'demo-worker', role: 'worker', projectId: project.id, cwd: home, actor: 'worker-1',
  attemptId: attempt.id, fencingToken: attempt.fencing_token, opening: `执行意图 ${intent.id}`,
});
await waitIdle(ctx, worker.agent);

await service.api.project(project.id);
console.log(JSON.stringify({ project: project.id, intent: intent.id, attempt: attempt.id, run: worker.run.runId }));
await ctx.fiber.dispose();
