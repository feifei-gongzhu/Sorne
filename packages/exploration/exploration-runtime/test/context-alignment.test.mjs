/**
 * 上下文传递对齐 ARTEX：worker 意图进 system prompt、planner 待办跨唤醒保留。
 *
 * 依据（ARTEX agent/worker.go:386-420 / agent/planner.go:43-52,106-145,432-433）：
 *   - worker 的「意图 + 完成条件 + 启动指令」拼进 **system prompt**，因为 system
 *     每次 run 重拼、不吃 compaction——长 run 里意图永远在场，续跑也不依赖
 *     transcript 是否还留着首条 user 消息；
 *   - planner 的**待办按任务持久**，每个唤醒是全新会话但 store 复用，于是串行
 *     利用链能记一次、多轮按依赖逐步派发。
 *
 * 本测试用真实 boot 组合 + 桩 LLM，直接读模型收到的请求（system 与 messages），
 * 断言这两条语义确实落地——不是断言我们自己的中间变量。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { boot } from "@deepseek-ai/dsh-app-boot";
import { LlmAdapter, ToolCallId } from "@deepseek-ai/dsh-llm";

import { renderPlannerTodos } from "../lib/adapter/native-agent-adapter.mjs";
import { buildWorkerIntentBlock } from "../lib/driver.mjs";
import { makeTempDir, removeTempDir, seedIntent } from "./helpers.mjs";

const PROOF_CONFIG = fileURLToPath(new URL("./profile/proof.patch.yml", import.meta.url));

/** 桩适配器：记录每次 stream 收到的完整请求（system + messages）。 */
class RecordingAdapter extends LlmAdapter {
  constructor() {
    super();
    this.queue = [];
    this.requests = [];
  }
  push(...entries) { this.queue.push(...entries); }
  async resolveModel(provider, model) { return { provider, id: model, name: model }; }
  async *stream(request) {
    this.requests.push(request);
    const entry = this.queue.shift();
    if (entry === undefined) throw new Error("RecordingAdapter: script exhausted");
    for (const chunk of entry) yield chunk;
  }
}

function text(value) {
  return [
    { type: "block-start", index: 0, blockType: "text" },
    ...Array.from(value, (char) => ({ type: "text-delta", index: 0, text: char })),
    { type: "block-end", index: 0, block: { type: "text", text: value } },
    { type: "finish", reason: { kind: "stop" } },
  ];
}

function toolCall(id, name, args) {
  const callId = ToolCallId(id);
  const json = JSON.stringify(args);
  return [
    { type: "block-start", index: 0, blockType: "tool-call" },
    { type: "tool-call-delta", index: 0, id: callId, name, argumentsDelta: json.slice(0, 4) },
    { type: "tool-call-delta", index: 0, id: callId, name, argumentsDelta: json.slice(4) },
    { type: "block-end", index: 0, block: { type: "tool-call", id: callId, name, arguments: json } },
    { type: "finish", reason: { kind: "tool-calls" } },
  ];
}

function waitForIdle(ctx, agent) {
  if (agent.status === "idle") return Promise.resolve();
  return new Promise((resolve) => {
    const dispose = ctx.on("agent/status", ({ agent: subject, status }) => {
      if (subject === agent && status === "idle") { dispose(); resolve(); }
    });
  });
}

/**
 * 把一次请求里的 system 正文与全部 user 文本拼出来。
 *
 * agent-loop 构造的请求**不设 `request.system`**：系统提示是 messages 里第一条
 * system-role 消息（packages/llm/llm/src/types.ts:568-575 GenerateOptions.messages
 * 注释：「a loop-built request passes the derived history (dsh-agent-loop), whose
 * leading system-role message carries the system prompt」）。两者都要看，否则
 * 会读到空 system 而误判。
 */
function requestTexts(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  const contentText = (content) => (Array.isArray(content)
    ? content.filter((part) => part?.type === "text").map((part) => part.text).join("\n")
    : typeof content === "string" ? content : "");
  const explicitSystem = typeof request?.system === "string"
    ? request.system
    : Array.isArray(request?.system)
      ? request.system.map((part) => (typeof part === "string" ? part : part?.text ?? "")).join("\n")
      : "";
  const systemRoleMessages = messages
    .filter((m) => m.role === "system")
    .map((m) => contentText(m.content))
    .join("\n");
  const system = [explicitSystem, systemRoleMessages].filter((part) => part !== "").join("\n");
  const user = messages
    .filter((m) => m.role === "user")
    .map((m) => contentText(m.content))
    .join("\n");
  return { system, user };
}

/** 真实组合 + 项目 + 意图 + 派发（复用 proof 组合的其他用例同一套姿势）。 */
async function setup(t) {
  const home = makeTempDir("exploration-ctx-home-");
  const cwd = makeTempDir("exploration-ctx-cwd-");
  t.after(() => { removeTempDir(home); removeTempDir(cwd); });
  process.env.DSH_HOME = home;
  const ctx = await boot("exploration-ctx", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", {
      name: "exploration-ctx",
      dir: join(home, "profiles", "exploration-ctx"),
      home,
      cwd: process.cwd(),
    });
  });
  const service = ctx.exploration;
  const adapter = service.adapter;
  const stub = new RecordingAdapter();
  ctx.llm.registerAdapter(["stub"], stub);
  await service.ready;
  return { ctx, service, adapter, stub, home, cwd };
}

test("worker 意图进 system prompt（user 消息里不再重复整条意图）", async (t) => {
  const { ctx, service, adapter, stub, cwd } = await setup(t);
  const { project } = await service.domain.createProject({
    actor: "ctx-1",
    name: "上下文传递：worker 意图",
    requirement: { goal: "验证意图进 system", scope: "本地夹具", deliverables: "意图在场证明" },
    scopeRules: { allow: ["http://127.0.0.1:9/*"], deny: [] },
  });
  await adapter.setModelBinding("worker", { provider: "stub", model: "stub-ctx" }, project.id);
  const intentQuestion = "专属意图标记-QUESTION-7f3a：采集目标首页基线";
  const intentId = await seedIntent(service.pctx, project.id, {
    question: intentQuestion,
    kind: "collect",
    successCriteria: "专属完成条件标记-CRITERIA-9b21",
  });
  const rtBinding = service.bind({}, { projectId: project.id, actor: "runtime-1", role: "runtime" });
  const dispatched = await service.domain.dispatchAttempt({
    session: rtBinding.session,
    intentId,
    workerId: "ctx-worker",
    assignmentId: "ASM-CTX-1",
  });

  stub.push(text("收到意图"));
  const run = await adapter.start({
    commandId: "ctx-worker-1",
    role: "worker",
    projectId: project.id,
    cwd,
    actor: "ctx-worker",
    attemptId: dispatched.attempt.id,
    fencingToken: dispatched.fencing_token,
    runContext: {
      // 用与 driver 完全一致的构造函数，避免测试手写一份、生产跑另一份。
      intentBlock: buildWorkerIntentBlock({
        intentId,
        question: intentQuestion,
        successCriteria: "专属完成条件标记-CRITERIA-9b21",
      }),
    },
    opening: `执行上面 system 里的意图 ${intentId}。`,
  });
  await waitForIdle(ctx, run.agent);

  assert.equal(stub.requests.length, 1, "worker 应恰好发出一次模型请求");
  const { system, user } = requestTexts(stub.requests[0]);
  // 完整意图（正文 + 完成条件 + 行动边界）在 system 里（ARTEX worker.go 的 sysBody 位置）
  assert.match(system, /本次意图（贯穿整个 run，不可遗忘）/, "system prompt 应含意图块标题");
  assert.match(system, new RegExp(intentId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "system prompt 应含意图编号");
  assert.match(system, /专属意图标记-QUESTION-7f3a/, "system prompt 应含意图正文");
  assert.match(system, /只做这一条/, "system prompt 应含行动边界");
  // 开机 user 只留启动指令 + 战局树（PTT 给一行摘要，这是 ARTEX 的 overview 位置）。
  // 关键不变量：**完整指令**（完成条件这类不可省略的约束）只在 system——user 侧会被
  // compaction 压缩，压缩后若还留着一份残缺的意图，模型就会按残本执行。
  assert.match(user, /执行上面 system 里的意图/);
  assert.doesNotMatch(user, /专属完成条件标记-CRITERIA-9b21/, "完整完成条件不得出现在会被压缩的 user 消息里");
  assert.doesNotMatch(user, /只做这一条/, "行动边界不得出现在会被压缩的 user 消息里");

  // 运行终态（生产由 driver 在收敛后调用 finish）应释放 run 上下文，
  // 防止同一 Agent 的下一轮 system prompt 误读上一条意图。
  await adapter.finish(run.run.runId, { reason: "converged" });
  assert.equal(service.runContextOf(run.agent), undefined, "run 终态应清空 run 上下文");
});

test("planner 待办跨唤醒保留：下一轮 user 输入含上一轮写的清单", async (t) => {
  const { ctx, service, adapter, stub, cwd } = await setup(t);
  const { project } = await service.domain.createProject({
    actor: "ctx-2",
    name: "上下文传递：planner 待办",
    requirement: { goal: "验证待办持久", scope: "本地夹具", deliverables: "待办在场证明" },
    scopeRules: { allow: ["http://127.0.0.1:9/*"], deny: [] },
  });
  await adapter.setModelBinding("planner", { provider: "stub", model: "stub-ctx" }, project.id);

  // 第一轮：planner 写一条待办。
  // 真实链路是 todo_write 工具 append 一个 todo/write 会话事件
  // （packages/todo/tool-todo/src/index.ts:200 `exec.agent.session.append('todo/write', { todos })`）；
  // 测试组合不挂该包（无依赖），这里直接 append 同一事件，验证适配器的持久化
  // 与下一轮注入——工具只是这次 append 的薄封装。
  const todoList = [
    { content: "串行链-1：拿到注入点（已完成）", status: "completed" },
    { content: "串行链-2：用注入点取凭据", status: "in_progress" },
    { content: "串行链-3：横向到管理员", status: "pending" },
  ];
  stub.push(text("待办已记录"));
  const round1 = await adapter.start({
    commandId: "ctx-planner-1",
    role: "planner",
    projectId: project.id,
    cwd,
    actor: "planner-driver",
    opening: "规划第 1 轮：先写下串行链待办。",
  });
  round1.agent.session.append("todo/write", { todos: todoList });
  await waitForIdle(ctx, round1.agent);

  // 待办确实落到 runtime 的持久表（按 projectId）
  const persisted = service.plannerTodoList(project.id);
  assert.equal(persisted.length, 3, `待办应持久 3 条，实际 ${JSON.stringify(persisted)}`);
  assert.equal(persisted[1].status, "in_progress");

  // 第二轮唤醒：全新会话，但 driver 会把上一轮写的清单拼进本轮 user 输入
  // （driver.plannerTodoBlock → renderPlannerTodos；ARTEX planner.go:449-462 同位置）。
  stub.push(text("按待办推进"));
  const round2 = await adapter.start({
    commandId: "ctx-planner-2",
    role: "planner",
    projectId: project.id,
    cwd,
    actor: "planner-driver",
    opening: "规划第 2 轮：按待办推进。" + renderPlannerTodos(service.plannerTodoList(project.id)),
  });
  await waitForIdle(ctx, round2.agent);

  assert.equal(stub.requests.length, 2, "两轮规划各一次模型请求");
  // ARTEX 分工：planner 的待办拼进**本轮 user 输入**（planner.go:449-462 把
  // renderPlannerTodos 接在 input 末尾），system 只留静态规划正文以保住缓存。
  const second = requestTexts(stub.requests[1]);
  assert.match(second.user, /你的规划待办（跨唤醒保留，上一轮你写的）/, "第二轮 user 应含待办块标题");
  assert.match(second.user, /串行链-2：用注入点取凭据/, "第二轮 user 应含上一轮写的待办正文");
  assert.match(second.user, /▶/, "in_progress 项应带 ▶ 标记");
  assert.match(second.user, /✔/, "completed 项应带 ✔ 标记");
  assert.doesNotMatch(second.system, /你的规划待办（跨唤醒保留/, "待办不进 system（保 system 稳定以复用缓存）");
  // 第一轮没有待办：不该凭空出现待办块
  const first = requestTexts(stub.requests[0]);
  assert.doesNotMatch(first.user, /你的规划待办（跨唤醒保留/, "首轮无待办时不应出现待办块");
  assert.doesNotMatch(first.system, /你的规划待办（跨唤醒保留/, "首轮 system 也不该有待办块");
});

test("worker 的 todo 不进入 planner 的持久待办（会话级 vs 跨唤醒）", async (t) => {
  const { ctx, service, adapter, stub, cwd } = await setup(t);
  const { project } = await service.domain.createProject({
    actor: "ctx-3",
    name: "上下文传递：todo 作用域隔离",
    requirement: { goal: "验证 todo 隔离", scope: "本地夹具", deliverables: "隔离证明" },
    scopeRules: { allow: ["http://127.0.0.1:9/*"], deny: [] },
  });
  await adapter.setModelBinding("worker", { provider: "stub", model: "stub-ctx" }, project.id);
  const intentId = await seedIntent(service.pctx, project.id, { question: "会话内清单", kind: "collect" });
  const rtBinding = service.bind({}, { projectId: project.id, actor: "runtime-1", role: "runtime" });
  const dispatched = await service.domain.dispatchAttempt({
    session: rtBinding.session,
    intentId,
    workerId: "ctx-worker",
    assignmentId: "ASM-CTX-3",
  });

  stub.push(text("完成"));
  const run = await adapter.start({
    commandId: "ctx-worker-3",
    role: "worker",
    projectId: project.id,
    cwd,
    actor: "ctx-worker",
    attemptId: dispatched.attempt.id,
    fencingToken: dispatched.fencing_token,
    runContext: { intentBlock: "\n\n【本次意图】只做这一条。" },
    opening: "执行意图。",
  });
  // worker 自己的会话内清单（ARTEX: actool.NewTodoStore()，退出即丢）
  run.agent.session.append("todo/write", {
    todos: [{ content: "worker 会话内清单不该跨轮", status: "pending" }],
  });
  await waitForIdle(ctx, run.agent);

  assert.deepEqual(service.plannerTodoList(project.id), [], "worker 的 todo 不应进 planner 的跨唤醒待办");
});
