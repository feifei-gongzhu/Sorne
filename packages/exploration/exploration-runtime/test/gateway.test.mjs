/**
 * 业务工具网关测试（T09 主段）—— 范围/前提/租约/fencing/幂等经 exploration-domain
 * 网关原文校验（语义以 Sorne lib/store/attempts.mjs 与 scope.mjs 为准，port 副本
 * 与原文逐字节一致，cmp 实测）；落定映射（succeeded/failed/mark_unknown/cancel）
 * 与项目角色网络工具拒绝为本运行时的翻译面。
 *
 * 并行安全：独立 mkdtemp 临时目录；不触网（网络工具仅断言放行决策，不实际发起请求）。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createRuntime } from "../lib/runtime.mjs";
import { gatewayPreExecute, gatewaySettleOnResult, extractTargets, extractBashTargets, NETWORK_TOOLS } from "../lib/gateway.mjs";
import { makeTempDir, removeTempDir, seedIntent, toolCallRow, toolCallCount, fakeExec, QUIET } from "./helpers.mjs";

const next = async () => ({ kind: "allow" });

const SCOPE_RULES = {
  allow: ["https://allowed.example.com/*"],
  deny: ["https://denied.example.com"],
};

/** 建运行时 + 项目 + 意图 + 派发 Attempt，并把 worker Agent 绑定到执行权。 */
async function setup(t, { scopeRules = SCOPE_RULES, bindWorker = true } = {}) {
  const dataDir = makeTempDir();
  t.after(() => removeTempDir(dataDir));
  const service = createRuntime({ logger: QUIET, dataDir });
  const { project } = await service.domain.createProject({
    actor: "tester",
    name: "T09 网关测试",
    scopeRules,
  });
  const intentId = await seedIntent(service.pctx, project.id);
  const runtimeAgent = {};
  const rtBinding = service.bind(runtimeAgent, {
    projectId: project.id,
    actor: "runtime-1",
    role: "runtime",
  });
  const dispatched = await service.domain.dispatchAttempt({
    session: rtBinding.session,
    intentId,
    workerId: "w1",
    assignmentId: `ASM-${Math.random().toString(36).slice(2, 8)}`,
  });
  let workerBinding = null;
  const workerAgent = {};
  if (bindWorker) {
    workerBinding = service.bind(workerAgent, {
      projectId: project.id,
      actor: "w1",
      role: "worker",
      attemptId: dispatched.attempt.id,
      fencingToken: dispatched.fencing_token,
    });
  }
  return { service, project, intentId, dispatched, workerAgent, workerBinding, rtBinding, dataDir };
}

test("网络工具目录只含 web_fetch/web_search", () => {
  assert.deepEqual([...NETWORK_TOOLS].sort(), ["web_fetch", "web_search"]);
});

test("extractTargets 合并 args 与 explicit 并去重（禁止 explicit 屏蔽真实参数）", () => {
  assert.deepEqual(extractTargets({ url: "https://a.example.com/" }), ["https://a.example.com/"]);
  assert.deepEqual(extractTargets({ urls: ["https://a/", "https://b/"] }), ["https://a/", "https://b/"]);
  assert.deepEqual(extractTargets({ targets: ["https://a/"], url: "https://first/" }), ["https://first/", "https://a/"]);
  assert.deepEqual(extractTargets({ target: "host.example.com" }), ["host.example.com"]);
  assert.deepEqual(extractTargets({ url: "https://a/" }, ["https://explicit/"]), ["https://a/", "https://explicit/"]);
  assert.deepEqual(extractTargets({ url: "https://a/" }, []), ["https://a/"]);
  assert.deepEqual(extractTargets({}), []);
  assert.throws(() => extractTargets({}, [42]), TypeError);
  assert.throws(() => extractTargets({}, 7), TypeError);
});

test("P0-3 范围闸门防绕过：模型自报 targets: [] 或伪造允许域无法绕过真实 url 校验", async (t) => {
  const s = await setup(t);
  const plannerAgent = {};
  s.service.bind(plannerAgent, { projectId: s.project.id, actor: "p1", role: "planner" });

  for (const agent of [s.workerAgent, plannerAgent]) {
    // 1. targets: [] 试图短路范围校验 → 仍提取 url 并拒绝
    const bypassEmpty = fakeExec("http_request", {
      method: "GET",
      url: "https://denied.example.com/secret",
      targets: [],
    }, agent);
    const d1 = await gatewayPreExecute(s.service, bypassEmpty, next);
    assert.equal(d1.kind, "deny");
    assert.equal(d1.info.code, "SCOPE_DENIED");

    // 2. targets 伪装为允许域 → 仍合并校验真实 url 并拒绝
    const bypassSpoof = fakeExec("http_request", {
      method: "GET",
      url: "https://denied.example.com/secret",
      targets: ["https://allowed.example.com/"],
    }, agent);
    const d2 = await gatewayPreExecute(s.service, bypassSpoof, next);
    assert.equal(d2.kind, "deny");
    assert.equal(d2.info.code, "SCOPE_DENIED");

    // 3. http_request 缺少任何目标 → 直接拒绝
    const missingUrl = fakeExec("http_request", { method: "GET" }, agent);
    const d3 = await gatewayPreExecute(s.service, missingUrl, next);
    assert.equal(d3.kind, "deny");
    assert.equal(d3.info.code, "BAD_REQUEST");
  }
});

test("P0-3 bash 命令目标提取：拒绝范围外目标，放行公开漏洞情报白名单与纯本地命令", async (t) => {
  assert.deepEqual(extractBashTargets("ls -la && cat README.md"), []);
  assert.deepEqual(
    extractBashTargets('curl -s "https://api.github.com/advisories?ecosystem=composer&affects=yiisoft/yii2"'),
    [],
    "公开漏洞情报白名单主机应放行",
  );
  assert.deepEqual(
    extractBashTargets("curl -s https://denied.example.com/admin"),
    ["https://denied.example.com/admin"],
  );
  assert.deepEqual(
    extractBashTargets("nmap -sV -p 80,443 denied.example.com"),
    ["denied.example.com"],
  );

  const s = await setup(t);
  // 范围外 curl → SCOPE_DENIED
  const deniedCurl = fakeExec("bash", { command: "curl -s https://denied.example.com/x" }, s.workerAgent);
  const d1 = await gatewayPreExecute(s.service, deniedCurl, next);
  assert.equal(d1.kind, "deny");
  assert.equal(d1.info.code, "SCOPE_DENIED");

  // 公开情报 curl → allow
  const intelCurl = fakeExec("bash", { command: 'curl -s "https://api.github.com/advisories?affects=yii2"' }, s.workerAgent);
  const d2 = await gatewayPreExecute(s.service, intelCurl, next);
  assert.equal(d2.kind, "allow");

  // 范围内 curl → allow
  const allowedCurl = fakeExec("bash", { command: "curl -s https://allowed.example.com/health" }, s.workerAgent);
  const d3 = await gatewayPreExecute(s.service, allowedCurl, next);
  assert.equal(d3.kind, "allow");
});

test("attempt 模式：登记 planned→启动 running→成功落定 succeeded（同一调用一行）", async (t) => {
  const s = await setup(t);
  const exec = fakeExec("read_record", { id: "O-1" }, s.workerAgent);
  const decision = await gatewayPreExecute(s.service, exec, next);
  assert.equal(decision.kind, "allow");
  assert.equal(await toolCallCount(s.service.pctx, s.project.id), 1);
  const pending = s.service.pendingOf(exec);
  assert.notEqual(pending, undefined);
  const row = await toolCallRow(s.service.pctx, s.project.id, pending.toolCallId);
  assert.equal(row.status, "running");
  assert.equal(row.tool_name, "read_record");
  // 成功落定 → complete succeeded（touchedTargets 为空）
  const settle = gatewaySettleOnResult(s.service, exec, { isError: false, value: {}, content: [] });
  assert.notEqual(settle, undefined);
  await settle;
  const done = await toolCallRow(s.service.pctx, s.project.id, pending.toolCallId);
  assert.equal(done.status, "succeeded");
  // 一次性：再落定无副作用（pending 已清）
  assert.equal(gatewaySettleOnResult(s.service, exec, { isError: false, value: {}, content: [] }), undefined);
});

test("attempt 模式：网关拒绝（范围 deny）→ deny 且不留登记行", async (t) => {
  const s = await setup(t);
  const exec = fakeExec("http_request", { method: "POST", url: "https://denied.example.com/x" }, s.workerAgent);
  const decision = await gatewayPreExecute(s.service, exec, next);
  assert.equal(decision.kind, "deny");
  assert.equal(decision.info.code, "SCOPE_DENIED");
  assert.match(decision.reason, /exploration-gateway/);
  assert.equal(await toolCallCount(s.service.pctx, s.project.id), 0);
});

test("attempt 模式：未列出目标 → SCOPE_UNRESOLVED（缺少范围不默认可操作）", async (t) => {
  const s = await setup(t);
  const exec = fakeExec("web_fetch_like", { url: "https://unlisted.example.com/" }, s.workerAgent);
  const decision = await gatewayPreExecute(s.service, exec, next);
  assert.equal(decision.kind, "deny");
  assert.equal(decision.info.code, "SCOPE_UNRESOLVED");
  assert.equal(await toolCallCount(s.service.pctx, s.project.id), 0);
});

test("attempt 模式：范围内目标逐跳放行（allow 条目 /v1/* 前缀语义）", async (t) => {
  const s = await setup(t);
  for (const url of ["https://allowed.example.com/a", "https://allowed.example.com/a/b?x=1"]) {
    const exec = fakeExec("http_request", { method: "GET", url }, s.workerAgent);
    const decision = await gatewayPreExecute(s.service, exec, next);
    assert.equal(decision.kind, "allow", url);
    assert.notEqual(s.service.pendingOf(exec), undefined);
  }
});

test("attempt 模式：fencing token 不匹配 → LEASE_EXPIRED 拒绝（旧执行者无执行权）", async (t) => {
  const s = await setup(t);
  s.service.setAttempt(s.workerAgent, { attemptId: s.dispatched.attempt.id, fencingToken: s.dispatched.fencing_token + 999 });
  const exec = fakeExec("read_record", { id: "O-1" }, s.workerAgent);
  const decision = await gatewayPreExecute(s.service, exec, next);
  assert.equal(decision.kind, "deny");
  assert.equal(decision.info.code, "LEASE_EXPIRED");
  assert.equal(await toolCallCount(s.service.pctx, s.project.id), 0);
});

test("attempt 模式：缺 fencingToken → 拒绝（§10.2 登记须持 token）", async (t) => {
  const s = await setup(t);
  s.service.setAttempt(s.workerAgent, { attemptId: s.dispatched.attempt.id, fencingToken: null });
  const exec = fakeExec("read_record", { id: "O-1" }, s.workerAgent);
  const decision = await gatewayPreExecute(s.service, exec, next);
  assert.equal(decision.kind, "deny");
  assert.equal(decision.info.code, "BAD_REQUEST");
});

test("project 模式：无 Attempt 的项目角色——范围内放行且不登记行，范围外拒绝", async (t) => {
  const s = await setup(t, { bindWorker: false });
  const plannerAgent = {};
  s.service.bind(plannerAgent, { projectId: s.project.id, actor: "p1", role: "planner" });

  const ok = fakeExec("read_record", { id: "O-1" }, plannerAgent);
  assert.equal((await gatewayPreExecute(s.service, ok, next)).kind, "allow");
  assert.equal(await toolCallCount(s.service.pctx, s.project.id), 0);

  const denied = fakeExec("web_fetch_like", { url: "https://denied.example.com/" }, plannerAgent);
  const decision = await gatewayPreExecute(s.service, denied, next);
  assert.equal(decision.kind, "deny");
  assert.equal(decision.info.code, "SCOPE_DENIED");
  assert.equal(await toolCallCount(s.service.pctx, s.project.id), 0);
});

test("未绑定 Agent 的调用不干预（网关只覆盖项目会话）", async (t) => {
  const s = await setup(t);
  const outsider = {};
  const exec = fakeExec("bash", { command: "ls" }, outsider);
  let called = false;
  const decision = await gatewayPreExecute(s.service, exec, async () => {
    called = true;
    return { kind: "allow" };
  });
  assert.equal(called, true);
  assert.equal(decision.kind, "allow");
  assert.equal(await toolCallCount(s.service.pctx, s.project.id), 0);
});

test("web_fetch/web_search 对项目角色放行（用户要求完全放开联网查阅）", async (t) => {
  const s = await setup(t);
  for (const name of ["web_fetch", "web_search"]) {
    const exec = fakeExec(name, { url: "https://any-site.example.com/" }, s.workerAgent);
    const decision = await gatewayPreExecute(s.service, exec, next);
    assert.equal(decision.kind, "allow", `${name} @ attempt 应放行`);
    assert.equal(decision.info.code, "NETWORK_TOOL_ALLOWED");
    assert.match(decision.reason, /不受授权范围约束/);
  }
  const plannerAgent = {};
  s.service.bind(plannerAgent, { projectId: s.project.id, actor: "p1", role: "planner" });
  const exec = fakeExec("web_fetch", { url: "https://outside-scope.example.com/" }, plannerAgent);
  const decision = await gatewayPreExecute(s.service, exec, next);
  assert.equal(decision.kind, "allow", "project 模式同样放行（含范围外地址）");
  assert.equal(await toolCallCount(s.service.pctx, s.project.id), 0, "放行不等于登记网关行：网络工具不走受控采集");
});

test("落定映射：ABORTED → mark_unknown；ABORTED_BEFORE_DISPATCH → cancel；失败 → complete failed", async (t) => {
  const s = await setup(t);

  const execAborted = fakeExec("read_record", { id: "O-1" }, s.workerAgent);
  await gatewayPreExecute(s.service, execAborted, next);
  const pendingAborted = s.service.pendingOf(execAborted);
  await gatewaySettleOnResult(s.service, execAborted, {
    isError: true,
    error: { name: "ABORTED", code: "ABORTED", message: "cancelled mid-run" },
    content: [],
  });
  assert.equal((await toolCallRow(s.service.pctx, s.project.id, pendingAborted.toolCallId)).status, "unknown");

  const execEarly = fakeExec("read_record", { id: "O-2" }, s.workerAgent);
  await gatewayPreExecute(s.service, execEarly, next);
  const pendingEarly = s.service.pendingOf(execEarly);
  await gatewaySettleOnResult(s.service, execEarly, {
    isError: true,
    error: { name: "ABORTED_BEFORE_DISPATCH", code: "ABORTED_BEFORE_DISPATCH", message: "cancelled pre-dispatch" },
    content: [],
  });
  assert.equal((await toolCallRow(s.service.pctx, s.project.id, pendingEarly.toolCallId)).status, "cancelled");

  const execFail = fakeExec("read_record", { id: "O-3" }, s.workerAgent);
  await gatewayPreExecute(s.service, execFail, next);
  const pendingFail = s.service.pendingOf(execFail);
  await gatewaySettleOnResult(s.service, execFail, {
    isError: true,
    error: { name: "ToolError", code: "NOT_FOUND", message: "record not found" },
    content: [],
  });
  const failed = await toolCallRow(s.service.pctx, s.project.id, pendingFail.toolCallId);
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "record not found");
});

test("触达目标的事后判定：complete 携带 touchedTargets（成功落定不因当前判定拒绝）", async (t) => {
  // §17：已发出操作记录实际结果，不假装撤回——范围内目标正常落定 succeeded。
  const s = await setup(t);
  const exec = fakeExec("http_request", { method: "GET", url: "https://allowed.example.com/a" }, s.workerAgent);
  await gatewayPreExecute(s.service, exec, next);
  const pending = s.service.pendingOf(exec);
  await gatewaySettleOnResult(s.service, exec, { isError: false, value: {}, content: [] });
  assert.equal((await toolCallRow(s.service.pctx, s.project.id, pending.toolCallId)).status, "succeeded");
});
