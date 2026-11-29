/**
 * 执行层闭环：Worker 的 http_request 真正发出请求 → 网关范围/租约校验 →
 * 响应体落盘为 blob + capture → 结果页可读。
 *
 * 这是“渗透测试能开始”的最小证据；不依赖外网，用本地 HTTP 服务。
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { boot } from "@deepseek-ai/dsh-app-boot";
import { LlmAdapter, ToolCallId } from "@deepseek-ai/dsh-llm";
import { dispatchAttempt } from "@deepseek-ai/exploration-domain/lib/store/attempts.mjs";
import { handleExplorationRequest } from "../lib/http.mjs";
import { readIntentChain } from "../lib/intent-chain.mjs";

import { makeTempDir, removeTempDir, seedIntent } from "./helpers.mjs";

const PROOF_CONFIG = fileURLToPath(new URL("./profile/proof.patch.yml", import.meta.url));

class StubAdapter extends LlmAdapter {
  constructor() { super(); this.queue = []; }
  push(...entries) { this.queue.push(...entries); }
  async resolveModel(provider, model) { return { provider, id: model, name: model }; }
  async *stream() {
    const entry = this.queue.shift();
    if (entry === undefined) throw new Error("StubAdapter: script exhausted");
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
  const callId = ToolCallId(id); const json = JSON.stringify(args);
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

test("执行层：http_request 落证据 + capture，结果页可读", async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "x-powered-by": "PHP/8.1",
      "set-cookie": "PHPSESSID=test-session; path=/",
    });
    res.end("<html><head><title>OA 登录</title></head><body>login form</body></html>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  const home = makeTempDir("exploration-probe-home-");
  const cwd = makeTempDir("exploration-probe-cwd-");
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    removeTempDir(home); removeTempDir(cwd);
  });
  process.env.DSH_HOME = home;

  const ctx = await boot("exploration-probe", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", { name: "exploration-probe", dir: join(home, "profiles", "exploration-probe"), home, cwd: process.cwd() });
  });

  try {
    const service = ctx.exploration;
    const adapter = service.adapter;
    const stub = new StubAdapter();
    ctx.llm.registerAdapter(["stub"], stub);
    const store = await service.ready;

    const { project } = await service.domain.createProject({
      actor: "probe-1",
      name: "执行层探针",
      requirement: { goal: `访问 http://127.0.0.1:${port}/`, scope: "仅本地测试服务", deliverables: "响应基线" },
      scopeRules: { allow: [`http://127.0.0.1:${port}/*`], deny: [] },
    });
    await adapter.setModelBinding("worker", { provider: "stub", model: "stub-probe" }, project.id);
    const intentId = await seedIntent(service.pctx, project.id, { question: "目标首页基线", kind: "collect" });
    const rtBinding = service.bind({}, { projectId: project.id, actor: "runtime-1", role: "runtime" });
    const dispatched = await service.domain.dispatchAttempt({
      session: rtBinding.session, intentId, workerId: "probe-worker", assignmentId: "ASM-PROBE-1",
    });

    stub.push(toolCall("probe-http-1", "http_request", { url: `http://127.0.0.1:${port}/`, method: "GET" }));
    stub.push(toolCall("probe-find-1", "submit_findings", {
      note: "首页基线",
      append_observation: { statement: "OA 登录页可访问，Server 未暴露，页面标题 OA 登录", conditions: ["GET /"] },
      propose_hypothesis: { statement: "OA 登录页使用 PHP 会话", conditions: ["Set-Cookie 含 PHPSESSID"] },
    }));
    stub.push(toolCall("probe-svc-1", "submit_findings", {
      note: "服务登记一",
      register_asset: { asset_type: "service", canonical_key: `http://127.0.0.1:${port}/`, canonicalization_version: "v1" },
    }));
    stub.push(toolCall("probe-svc-2", "submit_findings", {
      note: "服务登记二（默认端口/路径差异）",
      register_asset: { asset_type: "service", canonical_key: `http://127.0.0.1:${port}`, canonicalization_version: "D2-v1" },
    }));
    stub.push(toolCall("probe-asset-1", "submit_findings", {
      note: "资产登记一",
      register_asset: { asset_type: "product", canonical_key: "通达OA", canonicalization_version: "v1" },
    }));
    stub.push(toolCall("probe-asset-2", "submit_findings", {
      note: "资产登记二（同对象不同版本/空白）",
      append_observation: { statement: "通达OA 指纹摘要已复核" },
      register_asset: {
        asset_type: "product", canonical_key: "通达OA V11.x",
        facts: [{ kind: "fingerprint", value: "V11.x 候选，精确版本未确认", source_ref: "obs1" }],
      },
    }));
    stub.push(text("采集与观察已提交"));
    const run = await adapter.start({
      commandId: "probe-cmd-1", role: "worker", projectId: project.id, cwd, actor: "probe-worker",
      attemptId: dispatched.attempt.id, fencingToken: dispatched.fencing_token, opening: "采集目标首页",
    });
    await waitForIdle(ctx, run.agent);

    const captures = await store.runSerial((db) => db
      .prepare("SELECT id, attempt_id, request_url_exact, method, integrity_status, response_body_blob, response_headers_ref FROM captures WHERE project_id = ?")
      .all(project.id));
    assert.equal(captures.length, 1, `应登记一次采集：${JSON.stringify(captures)}`);
    assert.equal(captures[0].request_url_exact, `http://127.0.0.1:${port}/`);
    assert.equal(captures[0].integrity_status, "verified");
    assert.ok(captures[0].response_body_blob, "响应体应落为 blob");
    assert.ok(captures[0].response_headers_ref, "响应头（含 Set-Cookie）应落为 exchange_record blob");
    const headersRow = await store.runSerial((db) => db
      .prepare("SELECT sha256 FROM blobs WHERE project_id = ? AND id = ?")
      .get(project.id, captures[0].response_headers_ref));
    const { readBlobBytes } = await import("@deepseek-ai/exploration-domain/lib/store/evidence.mjs");
    const headersRead = await readBlobBytes(service.pctx, { projectId: project.id, sha256: headersRow.sha256 });
    const exchange = JSON.parse(headersRead.bytes.toString("utf8"));
    assert.equal(exchange.response.headers["set-cookie"], "PHPSESSID=test-session; path=/",
      `交换记录应含 Set-Cookie：${JSON.stringify(exchange)}`);
    assert.equal(exchange.request.method, "GET");

    const toolRows = await store.runSerial((db) => db
      .prepare("SELECT tool_name, status FROM tool_calls WHERE project_id = ? AND attempt_id = ?")
      .all(project.id, dispatched.attempt.id));
    assert.ok(toolRows.some((row) => row.tool_name === "http_request" && row.status === "succeeded"),
      `http_request 应成功落定：${JSON.stringify(toolRows)}`);

    const { chain } = await readIntentChain(service, { projectId: project.id, intentId });
    assert.equal(chain.attempts[0].deliverables.captures.length, 1, "任务链应带采集");
    assert.ok(chain.attempts[0].deliverables.observations.length >= 1, "任务链应带观察");

    // 同批观察自动写 supports → 自动复核的 Manifest 非空（不再必然 insufficient）。
    const job = await store.runSerial((db) => db
      .prepare("SELECT subject_id, evidence_manifest_id FROM verification_jobs WHERE project_id = ? ORDER BY created_seq DESC LIMIT 1")
      .get(project.id));
    assert.ok(job, "有采集支撑的假设应自动进入复核队列");
    const members = await store.runSerial((db) => db
      .prepare("SELECT COUNT(*) AS c FROM evidence_memberships WHERE project_id = ? AND subject_id = ?")
      .get(project.id, job.subject_id).c);
    assert.ok(members >= 1, `复核 Manifest 应有成员：${JSON.stringify(job)}`);

    const results = await handleExplorationRequest({
      service, api: service.api, method: "GET",
      pathname: `/api/exploration/projects/${project.id}/results`, query: new URLSearchParams(),
    });
    assert.equal(results.status, 200);
    assert.equal(results.body.summary.captures, 1, `结果页应统计采集：${JSON.stringify(results.body.summary)}`);
    assert.equal(results.body.deliverables.observations.length >= 1, true);

    // 资产身份统一：同对象不同 canonicalization_version/空白只保留一条；服务走 D2 规范化。
    const productAssets = await store.runSerial((db) => db
      .prepare("SELECT id, canonicalization_version, canonical_key FROM assets WHERE project_id = ? AND asset_type = 'product'")
      .all(project.id));
    assert.equal(productAssets.length, 1, `同对象应只有一条产品资产：${JSON.stringify(productAssets)}`);
    assert.equal(productAssets[0].canonicalization_version, "asset-identity-v1");
    assert.equal(productAssets[0].canonical_key, "通达OA");
    const appendedFacts = await store.runSerial((db) => db
      .prepare(`SELECT f.fact_kind, f.fact_value, f.source_ref, o.id AS observation_id
        FROM asset_facts f LEFT JOIN observations o ON o.id = f.source_ref
        WHERE f.project_id = ? AND f.asset_id = ? ORDER BY f.created_seq`)
      .all(project.id, productAssets[0].id));
    const fingerprintFact = appendedFacts.find((fact) => fact.fact_kind === "fingerprint");
    assert.ok(fingerprintFact, `资产事实应追加到已存在产品：${JSON.stringify(appendedFacts)}`);
    assert.equal(fingerprintFact.observation_id, fingerprintFact.source_ref, "事实来源必须保留同批观察的正式编号");
    assert.ok(appendedFacts.some((fact) => fact.fact_kind === "alias" && fact.fact_value === "通达OA V11.x"));
    // 产品键里的版本被拆成 version 子节点，而不是第二个产品。
    const versionAssets = await store.runSerial((db) => db
      .prepare("SELECT id, parent_asset_id, canonical_key FROM assets WHERE project_id = ? AND asset_type = 'version'")
      .all(project.id));
    assert.equal(versionAssets.length, 1, `版本应作为产品子节点：${JSON.stringify(versionAssets)}`);
    assert.equal(versionAssets[0].parent_asset_id, productAssets[0].id);
    assert.equal(versionAssets[0].canonical_key, "V11.x");
    const serviceAssets = await store.runSerial((db) => db
      .prepare("SELECT id, canonical_key FROM assets WHERE project_id = ? AND asset_type = 'host'")
      .all(project.id));
    assert.equal(serviceAssets.length, 1, `主机 URL 变体应归一：${JSON.stringify(serviceAssets)}`);
    assert.equal(serviceAssets[0].canonical_key, `http://127.0.0.1:${port}`);
  } finally {
    await ctx.fiber.dispose();
  }
});
