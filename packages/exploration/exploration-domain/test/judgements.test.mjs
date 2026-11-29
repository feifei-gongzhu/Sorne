/**
 * D2 —— 判断分层与漏洞状态机测试（规范 §8.1 §8.2 §8.4 §7.1 §7.2 §7.3）。
 *
 * 覆盖：
 *   - §8.1 四类语义边界：非流水线（三表独立成行）、原观察永留、一观察多判断、
 *     漏洞判断不得写 Fact 绕过验证（角色面 + 核实依据准入）；
 *   - §8.2 状态与权限：confirmed ≠ 持续存在、review 独立、依赖放行看有效性与
 *     复核标记（evaluatePrerequisite）；
 *   - §8.4 状态转换合同唯一实现（applyStateTransition）：确认/推翻/不足/冲突/
 *     复核/重开全表 + 版本三码（STALE_STATE/CLAIM_CHANGED/STALE_EVIDENCE）+
 *     发现者自证拒绝 + 必要检查 + overturn 显式声明；
 *   - §7.1 规范化版本化保留原始输入（不普遍小写路径/不删查询/不重排参数）、
 *     IP 与域名经解析关系相连不合并；
 *   - §7.2 模板可修正不丢样本（§20.3 场景 6 主责：数字路径推断错误可拆分）；
 *   - §7.3 候选组不替代漏洞身份、误合并可拆分（§20.3 场景 7 主责）；
 *   - §20.3 场景 11 主责：漏洞被推翻但下游事实有独立证据——保留下游事实、
 *     重查必要依赖；场景 19 配合面：suspected 即时持久化可引用、状态不被提升；
 *   - 真实事务与故障注入：SQLite TRIGGER RAISE 事务原子性、真实关库重启持久，
 *     不用 mock 代替真实行为（§20.3 末段）。
 *
 * 并行安全：独立 mkdtemp 临时目录 + 随机端口（helpers.mjs / 本文件 bootServer），
 * 不留后台进程、不触碰 ~/.sorne。
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { apply } from "../index.mjs";
import { issueSession } from "../lib/store/sessions.mjs";
import { closeStore, getStore, submit } from "../lib/store/record-service.mjs";
import {
  applyStateTransition,
  evaluatePrerequisite,
  parseRequiresState,
} from "../lib/store/judgements.mjs";
import {
  CANONICALIZATION_VERSION,
  canonicalizeHttpResource,
  canonicalizeServiceIdentity,
  derivePathTemplate,
} from "../lib/store/dedup.mjs";

const QUIET = { info: () => {}, warn: () => {}, error: () => {} };

/* ── 本文件私有 HTTP 工具（支持会话头；helpers 为冻结文件） ────────── */

async function call(base, method, path, { body, session, rawBody } = {}) {
  const headers = { origin: base };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (rawBody !== undefined) headers["content-type"] = "application/octet-stream";
  if (session) headers["x-sorne-session"] = session.session_token;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, body: json };
}

/** 重启演练专用服务器：显式 dataDir，关闭时不删目录（模拟进程退出再拉起）。 */
async function bootServer(dataDir) {
  let route;
  {
    const registered = [];
    apply({
      webServer: { register: (o) => (registered.push(o), () => {}) },
      logger: QUIET,
      effect: (fn) => fn(),
    }, { dataDir });
    route = registered[registered.length - 1];
  }
  const server = http.createServer((req, res) => route.handler(req, res));
  await new Promise((r, j) => {
    server.once("error", j);
    server.listen(0, "127.0.0.1", r);
  });
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((r) => server.close(r)),
  };
}

async function startServer() {
  const dataDir = mkdtempSync(join(tmpdir(), "sorne-d2-"));
  const server = await bootServer(dataDir);
  return { ...server, dataDir };
}

/* ── 夹具 ─────────────────────────────────────────────────────────── */

let subCounter = 0;
function nextSubId(prefix = "SUB") {
  subCounter += 1;
  return `${prefix}-D2-${String(subCounter).padStart(4, "0")}`;
}

async function createProject(base, name = "D2 测试项目") {
  const res = await call(base, "POST", "/sorne/projects", { body: { name } });
  assert.equal(res.status, 200, `创建项目失败：${JSON.stringify(res.body)}`);
  return res.body.project;
}

function workerSession(projectId, actor = "worker-a") {
  return issueSession({ project_id: projectId, actor, role: "worker" });
}
function verifierSession(projectId, actor = "verifier-x") {
  return issueSession({ project_id: projectId, actor, role: "reporter" });
}

function plannerSession(projectId, actor = "planner-1") {
  return issueSession({ project_id: projectId, actor, role: "planner" });
}
function orchestratorSession(projectId, actor = "orch-1") {
  return issueSession({ project_id: projectId, actor, role: "main" });
}
function runtimeSession(projectId, actor = "rt-1") {
  return issueSession({ project_id: projectId, actor, role: "runtime" });
}

/** 经真实端点固定一段证据（#11 rawBody 上传 + #12 采集登记），返回 blob/capture 编号。 */
async function seedCaptureHttp(base, projectId, content, seq) {
  const up = await call(
    base,
    "POST",
    `/sorne/evidence/blobs?project_id=${encodeURIComponent(projectId)}&representation=raw_body&source_kind=tool_gateway`,
    { rawBody: Buffer.from(content, "utf8") },
  );
  assert.equal(up.status, 200, `上传 Blob 失败：${JSON.stringify(up.body)}`);
  const cap = await call(base, "POST", "/sorne/captures", {
    body: {
      project_id: projectId,
      tool_call_id: `TC-S11-${seq}`,
      request_url_exact: `https://s11.test/api/login?seq=${seq}`,
      method: "POST",
      response_body_blob: up.body.blob_id,
      condition_snapshot_id: "COND-未登录",
      integrity_status: "verified",
    },
  });
  assert.equal(cap.status, 200, `建立采集失败：${JSON.stringify(cap.body)}`);
  const captureId = cap.body.capture ? cap.body.capture.capture_id : cap.body.capture_id;
  assert.ok(captureId, `采集响应缺少 capture_id：${JSON.stringify(cap.body).slice(0, 200)}`);
  return { blobId: up.body.blob_id, captureId };
}

/** 计划提交（真实 #20）建一条意图，返回意图编号。 */
async function planIntentHttp(base, projectId, intentSpec, tag) {
  const res = await call(base, "POST", "/sorne/plan-revisions", {
    body: {
      submission_id: `PLAN-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      plan_revision: "r1",
      intents: [{ op: "create", local_ref: "i1", success_criteria: "任何可核验产出", ...intentSpec }],
    },
    session: plannerSession(projectId),
  });
  assert.equal(res.status, 200, `计划提交失败：${JSON.stringify(res.body)}`);
  return res.body.ids.i1;
}

/** 验证任务（真实 #27，orchestrator 发起）。 */
async function requestJobHttp(base, session, input) {
  const res = await call(base, "POST", "/sorne/verification-requests", { body: input, session });
  assert.equal(res.status, 200, `验证请求失败：${JSON.stringify(res.body)}`);
  return res.body.job;
}

/** 验证结果（真实 #28，verifier 会话；checks 须覆盖策略 required_checks）。 */
async function submitResultHttp(base, verifier, job, outcome, { checks, ...overrides } = {}) {
  const res = await call(base, "POST", "/sorne/verification-results", {
    body: {
      job_id: job.id,
      claim_revision: job.claim_revision,
      verifier_identity: "verifier-llm-s11",
      verifier_kind: "llm_agent",
      policy_version: job.policy_version,
      reviewed_manifest_id: job.evidence_manifest_id,
      reviewed_evidence_revision: job.expected.evidence_revision,
      expected_state_version: job.expected.state_version,
      expected_assessment_epoch: job.expected.assessment_epoch,
      outcome,
      checks: checks || [{ name: "evidence_reviewed", passed: true, note: "证据审阅核对" }],
      supporting_refs: [],
      opposing_refs: [],
      limitations: "",
      suggested_followups: [],
      ...overrides,
    },
    session: verifier,
  });
  return res;
}

/** 经真实 POST /sorne/submissions 提交操作（真实事务与事件）。 */
async function submitOps(base, session, operations, submissionId) {
  const res = await call(base, "POST", "/sorne/submissions", {
    session,
    body: { submission_id: submissionId || nextSubId(), operations },
  });
  return res;
}

async function reportVulnerability(base, session, { category = "injection", location = "/login", assetId = null, conditions }, localRef = "v") {
  // 新闸门：漏洞上报必须同批携带观察作为证据。
  const res = await submitOps(base, session, [
    { op: "append_observation", local_ref: `${localRef}_obs`, statement: `触发 ${category} 于 ${location}`, conditions: [] },
    {
      op: "report_vulnerability",
      local_ref: localRef,
      category,
      location,
      ...(assetId ? { asset_id: assetId } : {}),
      ...(conditions ? { conditions } : {}),
    },
  ]);
  assert.equal(res.status, 200, `建漏洞失败：${JSON.stringify(res.body)}`);
  return res.body.ids[localRef];
}

/** 直写 D1 域的验证三件套（manifest + job + result）——D1 并行施工中，
 *  其表已冻结于 DDL；夹具按真实外键与唯一约束插入（C1 denied 夹具直写先例）。 */
function seedVerificationResult(db, { projectId, subjectId, subjectKind = "vulnerabilities", outcome, createdBy, evidenceRevision = 1, checks = "[]", tag }) {
  const id = tag || `VR-${subjectId}-${outcome}`;
  const policy = `pol-${id}-${evidenceRevision}`;
  const manifestId = `MAN-${id}`;
  const jobId = `JOB-${id}`;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO evidence_manifests (id, project_id, subject_id, subject_kind, claim_revision,
       policy_version, evidence_revision, members, conditions, content_hash, created_at, created_by, created_seq)
     VALUES (?, ?, ?, ?, 1, ?, ?, '[]', '[]', ?, ?, ?, 9)`,
  ).run(manifestId, projectId, subjectId, subjectKind, policy, evidenceRevision, `hash-${id}`, now, createdBy);
  db.prepare(
    `INSERT INTO verification_jobs (id, project_id, subject_id, subject_kind, claim_revision,
       condition_snapshot_id, policy_id, policy_version, evidence_manifest_id, expected_state_version,
       expected_evidence_revision, expected_assessment_epoch, requested_by, status, dedup_key,
       created_at, created_by, created_seq, updated_seq, state_version)
     VALUES (?, ?, ?, ?, 1, NULL, 'pol', ?, ?, 1, ?, 1, ?, 'completed', ?, ?, ?, 10, 0, 1)`,
  ).run(jobId, projectId, subjectId, subjectKind, policy, manifestId, evidenceRevision, createdBy, `dk-${id}`, now, createdBy);
  db.prepare(
    `INSERT INTO verification_results (id, project_id, job_id, subject_id, claim_revision,
       condition_snapshot_id, verifier_identity, verifier_kind, policy_version, reviewed_manifest_id,
       reviewed_evidence_revision, expected_state_version, expected_assessment_epoch, outcome, checks,
       supporting_refs, opposing_refs, limitations, suggested_followups, applied, created_at, created_by, created_seq)
     VALUES (?, ?, ?, ?, 1, NULL, ?, 'llm_agent', ?, ?, ?, 1, 1, ?, ?, '[]', '[]', '[]', '[]', 0, ?, ?, 11)`,
  ).run(id, projectId, jobId, subjectId, createdBy, policy, manifestId, evidenceRevision, outcome, checks, now, createdBy);
  return id;
}

/** 经唯一状态机确认漏洞（D1 将来的调用方式：runSerial 事务内调 applyStateTransition）。 */
async function confirmVulnerability(store, { projectId, vulnerabilityId, verifierActor = "verifier-x", evidenceRevision = 1 }) {
  const vrId = seedVerificationResult(store.db, {
    projectId,
    subjectId: vulnerabilityId,
    outcome: "supported",
    createdBy: verifierActor,
    evidenceRevision,
    tag: `VR-${vulnerabilityId}-sup-${evidenceRevision}`,
  });
  return store.runSerial((tx) =>
    applyStateTransition(tx, {
      project_id: projectId,
      subject_kind: "vulnerability",
      subject_id: vulnerabilityId,
      expected: { state_version: 1, claim_revision: 1, evidence_revision: evidenceRevision, assessment_epoch: 1 },
      action: "confirm",
      verification_result_id: vrId,
    }),
  );
}

/* ── 纯函数：§7.1 规范化与 §8.2 requires_state 语法 ─────────────────── */

test("§7.1 规范化只统一明确等价表示，不动路径/查询/参数", () => {
  // scheme/host 大小写与默认端口显式表示 → 同一服务身份
  const a = canonicalizeServiceIdentity({ scheme: "HTTPS", host: "API.Test", port: 443 });
  const b = canonicalizeServiceIdentity({ scheme: "https", host: "api.test" });
  assert.equal(a.canonical_key, b.canonical_key);
  assert.equal(a.canonical_key, "https://api.test");
  assert.equal(a.canonicalization_version, CANONICALIZATION_VERSION);
  // 非默认端口是不同身份
  const c = canonicalizeServiceIdentity({ scheme: "https", host: "api.test", port: 8443 });
  assert.equal(c.canonical_key, "https://api.test:8443");
  // 路径大小写不同 → 不同资源（不普遍小写路径）
  const r1 = canonicalizeHttpResource("https://api.test/Users/X?a=1&b=2");
  const r2 = canonicalizeHttpResource("https://api.test/users/x?a=1&b=2");
  assert.notEqual(r1.path_exact, r2.path_exact);
  assert.equal(r1.path_exact, "/Users/X");
  // 查询参数顺序不重排、重复参数不删（§7.1）
  const r3 = canonicalizeHttpResource("https://api.test/x?b=2&a=1&a=1");
  assert.equal(r3.query_exact, "?b=2&a=1&a=1");
  // 编码保留不解码、fragment 不属资源身份
  const r4 = canonicalizeHttpResource("https://api.test/a%2Fb?x=%41#frag");
  assert.equal(r4.path_exact, "/a%2Fb");
  assert.equal(r4.query_exact, "?x=%41");
  // 原始输入保留（url_exact 恒为原始串）
  assert.equal(r4.url_exact, "https://api.test/a%2Fb?x=%41#frag");
});

test("§7.2 路径模板推导：数字/UUID/Hash 段折叠，其余段保留", () => {
  assert.equal(derivePathTemplate("/users/10086").path_template, "/users/{n}");
  assert.equal(
    derivePathTemplate("/files/8b0f3a1c9d2e4f5667788990aabbccdd").path_template,
    "/files/{hash}",
  );
  assert.equal(
    derivePathTemplate("/u/123e4567-e89b-12d3-a456-426614174000").path_template,
    "/u/{uuid}",
  );
  const mixed = derivePathTemplate("/Users/10086/Orders");
  assert.equal(mixed.path_template, "/Users/{n}/Orders"); // 非参数段大小写保留
  assert.equal(mixed.rule_version, "path-template-v1");
});

test("§8.2 requires_state 受控语法解析与保守拒绝", () => {
  assert.deepEqual(parseRequiresState("confirmed"), { status: "confirmed" });
  assert.deepEqual(parseRequiresState("status=confirmed & review=clear"), { status: "confirmed", review: "clear" });
  assert.deepEqual(parseRequiresState(""), {});
  assert.equal(parseRequiresState("kind of confirmed maybe"), null);
  assert.equal(parseRequiresState("confirmed & confirmed"), null);
});

/* ── §8.1 语义边界 ───────────────────────────────────────────────── */

test("§8.1 一观察多判断非流水线：原观察永留，假设被拒后观察不变", async (t) => {
  const s = await startServer();
  t.after(async () => {
    await s.close();
    rmSync(s.dataDir, { recursive: true, force: true });
  });
  const project = await createProject(s.base);
  const worker = workerSession(project.id);
  const res = await submitOps(s.base, worker, [
    { op: "append_observation", local_ref: "obs", statement: "该请求响应为 500" },
    { op: "propose_hypothesis", local_ref: "hyp", statement: "输入可能影响后端查询" },
    { op: "append_observation", local_ref: "obs_vuln", statement: "触发证据", conditions: [] },
    { op: "report_vulnerability", local_ref: "vuln", category: "injection", location: "/login" },
    { op: "add_relation", from: "obs", type: "supports", to: "hyp" },
    { op: "add_relation", from: "obs", type: "supports", to: "vuln" },
  ]);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const { obs, hyp, vuln } = res.body.ids;
  // 三类对象是三行独立记录，不是同一行改类型（§8.1 非流水线）
  const store = await getStore({ dataDir: s.dataDir });
  // 2 条观察 = 原观察 + 漏洞证据观察（evidence 闸门自动要求）
  assert.equal(store.db.prepare("SELECT COUNT(*) c FROM observations").get().c, 2);
  assert.equal(store.db.prepare("SELECT COUNT(*) c FROM hypotheses").get().c, 1);
  assert.equal(store.db.prepare("SELECT COUNT(*) c FROM vulnerabilities").get().c, 1);
  // 同一观察支持多个判断（一观察多判断）
  const edges = store.db
    .prepare("SELECT * FROM relations WHERE from_id = ? AND relation_type = 'supports'")
    .all(obs);
  assert.deepEqual(new Set(edges.map((e) => e.to_id)), new Set([hyp, vuln]));
  // 假设被拒后，原观察原样保留（观察永不删除/改写）
  await store.runSerial((tx) =>
    applyStateTransition(tx, { project_id: project.id, subject_kind: "hypothesis", subject_id: hyp, expected: { state_version: 1 }, action: "reject", reason: "验证排除" }),
  );
  const obsRow = store.db.prepare("SELECT * FROM observations WHERE id = ?").get(obs);
  assert.equal(obsRow.statement, "该请求响应为 500");
  // 原观察永留 + 漏洞证据观察共 2 条（evidence 闸门要求）
  assert.equal(store.db.prepare("SELECT COUNT(*) c FROM observations").get().c, 2);
  await closeStore({ dataDir: s.dataDir });
});

test("§8.1 漏洞判断不得写 Fact：worker 角色被拒（角色面）", async (t) => {
  const s = await startServer();
  t.after(async () => {
    await s.close();
    rmSync(s.dataDir, { recursive: true, force: true });
  });
  const project = await createProject(s.base);
  const worker = workerSession(project.id, "w-inject");
  const res = await submitOps(s.base, worker, [
    { op: "record_fact", statement: "参数存在 SQL 注入", verification_refs: [] },
  ]);
  assert.equal(res.status, 403);
  assert.equal(res.body.code, "TRUST_DENIED");
  assert.match(res.body.message, /record_fact/);
});



/* ── §8.4 状态转换合同（唯一实现 applyStateTransition） ─────────────── */


test("§8.4 版本前提不匹配分别拒绝：STALE_STATE / CLAIM_CHANGED / STALE_EVIDENCE", async (t) => {
  const s = await startServer();
  t.after(async () => {
    await s.close();
    rmSync(s.dataDir, { recursive: true, force: true });
  });
  const project = await createProject(s.base);
  const worker = workerSession(project.id, "w-ver");
  const vulnId = await reportVulnerability(s.base, worker, {});
  const store = await getStore({ dataDir: s.dataDir });
  const vrId = seedVerificationResult(store.db, { projectId: project.id, subjectId: vulnId, outcome: "supported", createdBy: "verifier-ind" });
  const base = { project_id: project.id, subject_kind: "vulnerability", subject_id: vulnId, action: "confirm", verification_result_id: vrId };
  await assert.rejects(
    store.runSerial((tx) => applyStateTransition(tx, { ...base, expected: { state_version: 99 } })),
    (e) => e.code === "STALE_STATE",
  );
  await assert.rejects(
    store.runSerial((tx) => applyStateTransition(tx, { ...base, expected: { claim_revision: 7 } })),
    (e) => e.code === "CLAIM_CHANGED",
  );
  await assert.rejects(
    store.runSerial((tx) => applyStateTransition(tx, { ...base, expected: { evidence_revision: 7 } })),
    (e) => e.code === "STALE_EVIDENCE",
  );
  const row = store.db.prepare("SELECT * FROM vulnerabilities WHERE id = ?").get(vulnId);
  assert.equal(row.state_version, 1, "被拒的转换不得推进任何版本");
  await closeStore({ dataDir: s.dataDir });
});

test("§8.4/蓝图§8.3 发现者自证拒绝：验证结果提交者与判断创建者相同", async (t) => {
  const s = await startServer();
  t.after(async () => {
    await s.close();
    rmSync(s.dataDir, { recursive: true, force: true });
  });
  const project = await createProject(s.base);
  const worker = workerSession(project.id, "w-self");
  const vulnId = await reportVulnerability(s.base, worker, {});
  const store = await getStore({ dataDir: s.dataDir });
  const vrId = seedVerificationResult(store.db, { projectId: project.id, subjectId: vulnId, outcome: "supported", createdBy: "w-self" });
  await assert.rejects(
    store.runSerial((tx) =>
      applyStateTransition(tx, {
        project_id: project.id,
        subject_kind: "vulnerability",
        subject_id: vulnId,
        expected: { state_version: 1 },
        action: "confirm",
        verification_result_id: vrId,
      }),
    ),
    (e) => e.code === "PRECONDITION_INVALID" && /发现者不得自证/.test(e.message),
  );
  await closeStore({ dataDir: s.dataDir });
});

test("§8.4 必要检查未通过不得确认（checks 显式失败）", async (t) => {
  const s = await startServer();
  t.after(async () => {
    await s.close();
    rmSync(s.dataDir, { recursive: true, force: true });
  });
  const project = await createProject(s.base);
  const worker = workerSession(project.id, "w-chk");
  const vulnId = await reportVulnerability(s.base, worker, {});
  const store = await getStore({ dataDir: s.dataDir });
  const vrId = seedVerificationResult(store.db, {
    projectId: project.id,
    subjectId: vulnId,
    outcome: "supported",
    createdBy: "verifier-ind",
    checks: JSON.stringify([{ name: "复现请求", status: "failed" }]),
  });
  await assert.rejects(
    store.runSerial((tx) =>
      applyStateTransition(tx, {
        project_id: project.id,
        subject_kind: "vulnerability",
        subject_id: vulnId,
        expected: { state_version: 1 },
        action: "confirm",
        verification_result_id: vrId,
      }),
    ),
    (e) => e.code === "PRECONDITION_INVALID" && /必要检查/.test(e.message),
  );
  await closeStore({ dataDir: s.dataDir });
});


test("§8.4 验证 conflicting：review=disputed 独立于结论状态；重复冲突不虚增版本", async (t) => {
  const s = await startServer();
  t.after(async () => {
    await s.close();
    rmSync(s.dataDir, { recursive: true, force: true });
  });
  const project = await createProject(s.base);
  const worker = workerSession(project.id, "w-cfl");
  const vulnId = await reportVulnerability(s.base, worker, {});
  const store = await getStore({ dataDir: s.dataDir });
  const vr = seedVerificationResult(store.db, { projectId: project.id, subjectId: vulnId, outcome: "conflicting", createdBy: "verifier-ind", tag: "VR-CFL" });
  const out = await store.runSerial((tx) =>
    applyStateTransition(tx, { project_id: project.id, subject_kind: "vulnerability", subject_id: vulnId, expected: { state_version: 1 }, action: "mark_conflicting", verification_result_id: vr }),
  );
  // ARTEX 语义：上报即 confirmed；冲突只改复核状态，不翻转结论。
  assert.equal(out.subject.status, "confirmed", "冲突不改变结论状态");
  assert.equal(out.subject.review, "disputed");
  // 再次报告冲突：受理但无字段变化（不虚增版本）
  const again = await store.runSerial((tx) =>
    applyStateTransition(tx, { project_id: project.id, subject_kind: "vulnerability", subject_id: vulnId, expected: { state_version: 2 }, action: "mark_conflicting" }),
  );
  assert.deepEqual(again.changed_fields, []);
  const row = store.db.prepare("SELECT * FROM vulnerabilities WHERE id = ?").get(vulnId);
  assert.equal(row.state_version, 2);
  await closeStore({ dataDir: s.dataDir });
});
/* ── §7.1：资产规范化与解析关系（经真实提交通道） ──────────────────── */

test("§7.1 服务资产规范化版本化：等价表示归并、原始输入保留、并发身份靠唯一约束", async (t) => {
  const s = await startServer();
  t.after(async () => {
    await s.close();
    rmSync(s.dataDir, { recursive: true, force: true });
  });
  const project = await createProject(s.base);
  const worker = workerSession(project.id, "w-asset");
  const r1 = await submitOps(s.base, worker, [
    { op: "register_service_asset", local_ref: "svc1", url: "HTTPS://API.Test:443" },
  ]);
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  const first = r1.body.ids.svc1;
  assert.equal(r1.body.accepted_operations[0].id, first);
  // 等价表示（大小写/显式默认端口）→ 同一节点（唯一约束归并，无覆盖）
  const r2 = await submitOps(s.base, worker, [
    { op: "register_service_asset", local_ref: "svc2", url: "https://api.test" },
  ]);
  assert.equal(r2.status, 200);
  assert.equal(r2.body.ids.svc2, first, "等价服务身份归并为同一资产节点");
  assert.ok(r2.body.warnings.some((w) => /归并/.test(w)));
  const store = await getStore({ dataDir: s.dataDir });
  const row = store.db.prepare("SELECT * FROM assets WHERE id = ?").get(first);
  assert.equal(row.canonicalization_version, CANONICALIZATION_VERSION, "规范化规则版本随行");
  assert.equal(row.original_input, "HTTPS://API.Test:443", "原始输入保留，不被后续输入覆盖");
  assert.equal(store.db.prepare("SELECT COUNT(*) c FROM assets WHERE asset_type='host'").get().c, 1, "根节点统一为 host");
  assert.equal(store.db.prepare("SELECT fact_value FROM asset_facts WHERE project_id = ? AND asset_id = ? AND fact_kind = 'alias'")
    .get(project.id, first).fact_value, "https://api.test", "等价主机写法以追加别名保留");
  await closeStore({ dataDir: s.dataDir });
});

test("§7.1 HTTP 资源样本：精确身份保留参数组合，不因资产合并丢失", async (t) => {
  const s = await startServer();
  t.after(async () => {
    await s.close();
    rmSync(s.dataDir, { recursive: true, force: true });
  });
  const project = await createProject(s.base);
  const worker = workerSession(project.id, "w-res");
  const r1 = await submitOps(s.base, worker, [
    { op: "register_http_resource", local_ref: "res1", url: "https://api.test/users/10086?debug=1", method: "GET" },
  ]);
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  // 参数组合不同 → 不同资源样本（各自保留），同一服务资产
  const r2 = await submitOps(s.base, worker, [
    { op: "register_http_resource", local_ref: "res2", url: "https://api.test/users/10086", method: "GET" },
  ]);
  assert.equal(r2.status, 200);
  assert.notEqual(r2.body.ids.res2, r1.body.ids.res1);
  const store = await getStore({ dataDir: s.dataDir });
  const rows = store.db.prepare("SELECT * FROM resources ORDER BY created_seq").all();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].query_exact, "?debug=1");
  assert.equal(rows[1].query_exact, "");
  assert.equal(rows[0].asset_id, rows[1].asset_id, "两样本归并到同一服务资产（资产归并不丢样本）");
  // 同一提交重试幂等由 A1 承载；不同提交重复登记同一样本 → 去重警告不报错
  const r3 = await submitOps(s.base, worker, [
    { op: "register_http_resource", url: "https://api.test/users/10086?debug=1", method: "GET" },
  ]);
  assert.equal(r3.status, 200);
  assert.equal(r3.body.accepted_operations[0].id, r1.body.ids.res1);
  assert.ok(r3.body.warnings.some((w) => /资源样本已存在/.test(w)));
  assert.equal(store.db.prepare("SELECT COUNT(*) c FROM resources").get().c, 2, "去重不产生重复样本行");
  await closeStore({ dataDir: s.dataDir });
});

test("§7.1 资源兜底登记复用主机节点，不新建第二个根", async (t) => {
  const s = await startServer();
  t.after(async () => {
    await s.close();
    rmSync(s.dataDir, { recursive: true, force: true });
  });
  const project = await createProject(s.base);
  const worker = workerSession(project.id, "w-res-host");
  const r1 = await submitOps(s.base, worker, [
    { op: "register_service_asset", local_ref: "svc", url: "http://oa.example.test:80", asset_type: "host" },
  ]);
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  const hostId = r1.body.ids.svc;
  // 采集路径登记资源（如 http_request 兜底）必须归到同一主机，而不是新建 service 根。
  const r2 = await submitOps(s.base, worker, [
    { op: "register_http_resource", local_ref: "res", url: "http://oa.example.test/login.php?x=1", method: "GET" },
  ]);
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  const store = await getStore({ dataDir: s.dataDir });
  assert.equal(store.db.prepare("SELECT COUNT(*) c FROM assets WHERE project_id = ?").get(project.id).c, 1);
  const root = store.db.prepare("SELECT * FROM assets WHERE project_id = ?").get(project.id);
  assert.equal(root.id, hostId);
  assert.equal(root.asset_type, "host", "根节点统一为 host");
  assert.equal(store.db.prepare("SELECT asset_id FROM resources").get().asset_id, hostId);
  await closeStore({ dataDir: s.dataDir });
});

test("§7.1 IP 与域名经解析关系相连不合并", async (t) => {
  const s = await startServer();
  t.after(async () => {
    await s.close();
    rmSync(s.dataDir, { recursive: true, force: true });
  });
  const project = await createProject(s.base);
  const worker = workerSession(project.id, "w-dns");
  const res = await submitOps(s.base, worker, [
    { op: "observe_resolution", domain: "Api.Test", ip: "10.0.0.5", observed_via: "capture E-1" },
  ]);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  // A1 回执只透传操作主 id（域名资产）；IP 资产与解析边从库取（真实行为验证）
  const domainAssetId = res.body.accepted_operations[0].id;
  assert.ok(domainAssetId, "回执带回域名资产主编号");
  const store = await getStore({ dataDir: s.dataDir });
  const ipa = store.db
    .prepare("SELECT * FROM assets WHERE project_id = ? AND asset_type = 'ip'")
    .get(project.id);
  const edge = store.db
    .prepare("SELECT * FROM relations WHERE relation_type = 'related_to' AND retracted_at IS NULL")
    .get();
  assert.ok(ipa, "IP 资产节点已建立");
  assert.ok(edge, "解析关系边已建立");
  assert.notEqual(domainAssetId, ipa.id, "域名与 IP 是两个独立资产节点");
  const dom = store.db.prepare("SELECT * FROM assets WHERE id = ?").get(domainAssetId);
  assert.equal(dom.asset_type, "domain");
  assert.equal(ipa.asset_type, "ip");
  assert.equal(dom.canonical_key, "api.test");
  assert.equal(dom.original_input, "Api.Test");
  assert.equal(edge.from_id, domainAssetId);
  assert.equal(edge.to_id, ipa.id);
  assert.equal(JSON.parse(edge.conditions).kind, "dns_resolution");
  assert.ok(res.body.warnings.some((w) => /未合并为同一资产/.test(w)), "回执说明未合并（§7.1）");
  await closeStore({ dataDir: s.dataDir });
});

/* ── §7.2 / §20.3 场景 6（D2 主责）：模板可修正不丢样本 ─────────────── */

test("模板拆分不丢样本与引用（§20.3 场景 6）", async (t) => {
  const s = await startServer();
  t.after(async () => {
    await s.close();
    rmSync(s.dataDir, { recursive: true, force: true });
  });
  const project = await createProject(s.base);
  const worker = workerSession(project.id, "w-tpl");
  // 具体样本：精确 URL 与参数组合入库（资源身份保留）
  const sub = await submitOps(s.base, worker, [
    { op: "register_http_resource", local_ref: "r1", url: "https://api.test/users/10086?debug=1", method: "GET" },
    { op: "register_http_resource", local_ref: "r2", url: "https://api.test/users/20086", method: "GET" },
    {
      op: "propose_endpoint_template",
      local_ref: "tpl",
      resource_ids: ["r1", "r2"],
      captured_from: ["capture CAP-0101", "capture CAP-0102"],
    },
  ]);
  assert.equal(sub.status, 200, JSON.stringify(sub.body));
  const { r1, r2, tpl } = sub.body.ids;
  // 数字路径折叠为候选模板；具体 URL 仍保留
  const store = await getStore({ dataDir: s.dataDir });
  const tplRow = store.db.prepare("SELECT * FROM endpoint_templates WHERE id = ?").get(tpl);
  assert.equal(tplRow.status, "candidate");
  assert.equal(tplRow.path_template, "/users/{n}");
  const membersBefore = store.db
    .prepare("SELECT * FROM template_members WHERE template_id = ? ORDER BY resource_id")
    .all(tpl);
  assert.equal(membersBefore.length, 2);
  // 推断错误：/users/20086 实为订单号语义（不同接口族）→ 拆分到新模板
  const splitRes = await submitOps(s.base, worker, [
    {
      op: "revise_endpoint_template",
      template_id: tpl,
      action: "split",
      expected_state_version: 1,
      reason: "20086 段为订单号语义，接口族不同",
      split_targets: [{ resource_ids: [r2], path_template: "/users/{orderId}" }],
    },
  ]);
  assert.equal(splitRes.status, 200, JSON.stringify(splitRes.body));
  assert.equal(splitRes.body.accepted_operations[0].id, tpl, "回执主编号为被修订模板");
  const tplAfter = store.db.prepare("SELECT * FROM endpoint_templates WHERE id = ?").get(tpl);
  assert.equal(tplAfter.status, "split");
  // 拆分产生的新模板从库取（事件 payload 与 warnings 亦携带其编号）
  const newTpl = store.db
    .prepare("SELECT * FROM endpoint_templates WHERE project_id = ? AND path_template = '/users/{orderId}'")
    .get(project.id);
  assert.ok(newTpl, "拆分目标模板已创建");
  assert.equal(newTpl.status, "candidate");
  const newTplId = newTpl.id;
  assert.ok(splitRes.body.warnings.some((w) => w.includes(newTplId)), "回执 warnings 携带新模板编号");
  // 原样本与引用不丢失（§20.3 场景 6 观察点）
  assert.equal(store.db.prepare("SELECT COUNT(*) c FROM resources").get().c, 2, "资源样本行全部保留");
  const res1 = store.db.prepare("SELECT * FROM resources WHERE id = ?").get(r1);
  const res2 = store.db.prepare("SELECT * FROM resources WHERE id = ?").get(r2);
  assert.equal(res1.url_exact, "https://api.test/users/10086?debug=1");
  assert.equal(res2.url_exact, "https://api.test/users/20086");
  // 被移样本的成员关系重挂且 captured_from 保留
  const moved = store.db.prepare("SELECT * FROM template_members WHERE template_id = ? AND resource_id = ?").get(newTplId, r2);
  assert.equal(moved.captured_from, "capture CAP-0102", "样本来源随成员移动保留");
  assert.equal(store.db.prepare("SELECT COUNT(*) c FROM template_members WHERE template_id = ?").get(tpl).c, 1, "原模板保留未移动样本");
  const stayed = store.db.prepare("SELECT * FROM template_members WHERE template_id = ?").all(tpl)[0];
  assert.equal(stayed.resource_id, r1);
  assert.equal(stayed.captured_from, "capture CAP-0101");
  await closeStore({ dataDir: s.dataDir });
});

test("§7.2 模板确认/撤回走修改型版本检查；非法动作与过期版本被拒", async (t) => {
  const s = await startServer();
  t.after(async () => {
    await s.close();
    rmSync(s.dataDir, { recursive: true, force: true });
  });
  const project = await createProject(s.base);
  const worker = workerSession(project.id, "w-tpl2");
  const sub = await submitOps(s.base, worker, [
    { op: "register_http_resource", local_ref: "r", url: "https://api.test/items/77", method: "GET" },
    { op: "propose_endpoint_template", local_ref: "tpl", resource_ids: ["r"] },
  ]);
  const tpl = sub.body.ids.tpl;
  // 修改型：缺 expected_state_version 拒绝；错误值 STALE_STATE
  let res = await submitOps(s.base, worker, [
    { op: "revise_endpoint_template", template_id: tpl, action: "confirm", reason: "样本充足" },
  ]);
  assert.equal(res.status, 400);
  res = await submitOps(s.base, worker, [
    { op: "revise_endpoint_template", template_id: tpl, action: "confirm", expected_state_version: 9, reason: "样本充足" },
  ]);
  assert.equal(res.status, 422);
  assert.equal(res.body.code, "STALE_STATE");
  // 正确版本确认
  res = await submitOps(s.base, worker, [
    { op: "revise_endpoint_template", template_id: tpl, action: "confirm", expected_state_version: 1, reason: "样本充足" },
  ]);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const store = await getStore({ dataDir: s.dataDir });
  assert.equal(store.db.prepare("SELECT status FROM endpoint_templates WHERE id = ?").get(tpl).status, "confirmed");
  // 已确认模板重复确认被拒（§7.2 状态机）
  res = await submitOps(s.base, worker, [
    { op: "revise_endpoint_template", template_id: tpl, action: "confirm", expected_state_version: 2, reason: "再确认" },
  ]);
  assert.equal(res.status, 422);
  assert.equal(res.body.code, "PRECONDITION_INVALID");
  // 撤回保留样本
  res = await submitOps(s.base, worker, [
    { op: "revise_endpoint_template", template_id: tpl, action: "withdraw", expected_state_version: 2, reason: "误报" },
  ]);
  assert.equal(res.status, 200);
  assert.equal(store.db.prepare("SELECT COUNT(*) c FROM template_members WHERE template_id = ?").get(tpl).c, 1, "撤回不清除样本成员");
  assert.equal(store.db.prepare("SELECT COUNT(*) c FROM resources").get().c, 1);
  await closeStore({ dataDir: s.dataDir });
});

/* ── §7.3 / §20.3 场景 7（D2 主责）：候选组不替代漏洞身份 ────────────── */


/* ── 假设/事实状态机（§8.2 行） ───────────────────────────────────── */


/* ── #30 漏洞台账视图 ─────────────────────────────────────────────── */


test("#30 台账候选组视图不改变漏洞身份（组信息只是视图聚合）", async (t) => {
  const s = await startServer();
  t.after(async () => {
    await s.close();
    rmSync(s.dataDir, { recursive: true, force: true });
  });
  const project = await createProject(s.base);
  const worker = workerSession(project.id, "w-view");
  const v1 = await reportVulnerability(s.base, worker, {}, "v1");
  const v2 = await reportVulnerability(s.base, worker, { category: "ssrf" }, "v2");
  const mergeRes = await submitOps(s.base, worker, [
    { op: "merge_candidate_group", member_ids: [v1, v2], primary_id: v1, reason: "组视图检查" },
  ]);
  assert.equal(mergeRes.status, 200);
  const store = await getStore({ dataDir: s.dataDir });
  // 组只是聚合视图：两行漏洞仍在、无任何字段被组改写
  assert.equal(store.db.prepare("SELECT COUNT(*) c FROM vulnerabilities").get().c, 2);
  const list = await call(s.base, "GET", `/sorne/vulnerabilities?project_id=${project.id}`);
  assert.equal(list.body.vulnerabilities.length, 2);
  await closeStore({ dataDir: s.dataDir });
});

/* ── v1.6 资产分层记忆树：层级、版本拆分、同父唯一、任务锚点 ───────── */

test("v1.6 资产树：主机→产品→版本/入口/组件；同父唯一、版本不升格为产品、任务锚定节点", async (t) => {
  const s = await startServer();
  t.after(async () => {
    await s.close();
    rmSync(s.dataDir, { recursive: true, force: true });
  });
  const project = await createProject(s.base, "资产树项目");
  const worker = workerSession(project.id, "w-tree");

  const hostRes = await submitOps(s.base, worker, [
    { op: "register_service_asset", local_ref: "h1", url: "http://oa.tree.test:80", asset_type: "host" },
  ]);
  assert.equal(hostRes.status, 200, JSON.stringify(hostRes.body));
  const hostId = hostRes.body.ids.h1;

  const productRes = await submitOps(s.base, worker, [
    {
      op: "register_asset", local_ref: "p1", asset_type: "product",
      canonicalization_version: "asset-identity-v1", canonical_key: "通达OA", parent_asset_id: hostId,
    },
  ]);
  assert.equal(productRes.status, 200, JSON.stringify(productRes.body));
  const productId = productRes.body.ids.p1;

  // 产品键带版本：产品身份保持族级（复用同一 product），版本候选落到 version 子节点。
  const versionRes = await submitOps(s.base, worker, [
    {
      op: "register_asset", local_ref: "p2", asset_type: "product",
      canonicalization_version: "asset-identity-v1", canonical_key: "通达OA V11.5", parent_asset_id: hostId,
    },
  ]);
  assert.equal(versionRes.status, 200, JSON.stringify(versionRes.body));
  assert.equal(versionRes.body.ids.p2, productId, "同一父节点下的产品族不重复建节点");

  const componentRes = await submitOps(s.base, worker, [
    {
      op: "register_asset", local_ref: "c1", asset_type: "component",
      canonicalization_version: "asset-identity-v1", canonical_key: "nginx", parent_asset_id: productId,
    },
  ]);
  assert.equal(componentRes.status, 200, JSON.stringify(componentRes.body));

  // 第二台主机下同名组件是不同实例：允许，不因全项目同名而拒绝。
  const host2 = await submitOps(s.base, worker, [
    { op: "register_service_asset", local_ref: "h2", url: "http://app.tree.test", asset_type: "host" },
  ]);
  const host2Id = host2.body.ids.h2;
  const product2 = await submitOps(s.base, worker, [
    {
      op: "register_asset", local_ref: "p3", asset_type: "product",
      canonicalization_version: "asset-identity-v1", canonical_key: "通达OA", parent_asset_id: host2Id,
    },
  ]);
  const product2Id = product2.body.ids.p3;
  assert.notEqual(product2Id, productId, "不同父节点下的同名产品是不同实例");
  const component2 = await submitOps(s.base, worker, [
    {
      op: "register_asset", local_ref: "c2", asset_type: "component",
      canonicalization_version: "asset-identity-v1", canonical_key: "nginx", parent_asset_id: product2Id,
    },
  ]);
  assert.equal(component2.status, 200, JSON.stringify(component2.body));

  const { readAssetTree, readAssetNode } = await import("../lib/store/asset-tree.mjs");
  const tree = await readAssetTree({ dataDir: s.dataDir }, { projectId: project.id });
  assert.equal(tree.roots.length, 2, "两个主机根节点");
  const hostNode = tree.roots.find((node) => node.id === hostId);
  const productNode = hostNode.children.find((node) => node.id === productId);
  assert.ok(productNode, "产品挂在主机下");
  const versions = productNode.children.filter((node) => node.asset_type === "version");
  const components = productNode.children.filter((node) => node.asset_type === "component");
  assert.equal(versions.length, 1, `产品下应有版本子节点：${JSON.stringify(productNode.children.map((c) => c.canonical_key))}`);
  assert.equal(versions[0].canonical_key, "V11.5");
  assert.equal(components.length, 1);
  assert.equal(components[0].canonical_key, "nginx");
  assert.deepEqual(versions[0].path, [hostId, productId, versions[0].id]);

  // 任务锚点：intent.target_asset_ids 指向产品节点 → 树上该节点可见任务。
  const scopeRes = await call(s.base, "POST", "/sorne/scope-revisions", {
    body: { project_id: project.id, rules: { allow: ["*.tree.test"], deny: [], pending: [] }, summary: "资产树测试范围" },
  });
  assert.equal(scopeRes.status, 200, JSON.stringify(scopeRes.body));
  const planner = plannerSession(project.id, "planner-tree");
  const { receivePlanRevision } = await import("../lib/store/intents.mjs");
  await receivePlanRevision({ dataDir: s.dataDir }, {
    session: planner,
    envelope: {
      submission_id: "PLAN-TREE-0001",
      plan_revision: "r1",
      input_boundary: "0",
      intents: [{
        op: "create", kind: "investigate", question: "确认通达OA版本",
        rationale: "版本决定后续弱点面", target_asset_ids: [productId],
        success_criteria: "给出带证据的版本结论", deliverables: ["带证据的观察记录"], priority: 1,
      }],
    },
  });
  const treeWithTasks = await readAssetTree({ dataDir: s.dataDir }, { projectId: project.id });
  const withTasks = treeWithTasks.roots.find((node) => node.id === hostId)
    .children.find((node) => node.id === productId);
  assert.equal(withTasks.tasks.length >= 1, true, "产品节点应带锚定任务");
  assert.equal(withTasks.counts.open_tasks >= 1, true);

  const detail = await readAssetNode({ dataDir: s.dataDir }, { projectId: project.id, assetId: productId });
  assert.equal(detail.asset.id, productId);
  assert.equal(detail.children.length >= 2, true);
  assert.equal(detail.tasks.length >= 1, true);
  await closeStore({ dataDir: s.dataDir });
});

/* ── v1.6 指纹形态：Tongda2000 MYOA 2015 并入通达OA族，不另建顶层产品 ── */

test("v1.6 资产树：指纹横幅 Tongda2000 MYOA 2015 并入通达OA产品族并保留原始写法", async (t) => {
  const s = await startServer();
  t.after(async () => {
    await s.close();
    rmSync(s.dataDir, { recursive: true, force: true });
  });
  const project = await createProject(s.base, "指纹归并项目");
  const worker = workerSession(project.id, "w-fp");

  const hostRes = await submitOps(s.base, worker, [
    { op: "register_service_asset", local_ref: "h1", url: "http://oa.jou.edu.cn", asset_type: "host" },
  ]);
  assert.equal(hostRes.status, 200, JSON.stringify(hostRes.body));
  const hostId = hostRes.body.ids.h1;

  const firstRes = await submitOps(s.base, worker, [
    {
      op: "register_asset", local_ref: "p1", asset_type: "product",
      canonicalization_version: "asset-identity-v1", canonical_key: "通达OA", parent_asset_id: hostId,
    },
  ]);
  assert.equal(firstRes.status, 200, JSON.stringify(firstRes.body));
  const productId = firstRes.body.ids.p1;

  // 真实指纹横幅写法：产品身份必须归并为同一族节点，拆出的版本落到子节点。
  const fpRes = await submitOps(s.base, worker, [
    {
      op: "register_asset", local_ref: "p2", asset_type: "product",
      canonicalization_version: "asset-identity-v1", canonical_key: "Tongda2000 MYOA 2015", parent_asset_id: hostId,
    },
  ]);
  assert.equal(fpRes.status, 200, JSON.stringify(fpRes.body));
  assert.equal(fpRes.body.ids.p2, productId, "指纹写法并入同一产品族节点，不新建产品");

  const store = await getStore({ dataDir: s.dataDir });
  const versionRow = store.db
    .prepare("SELECT id, canonical_key, original_input FROM assets WHERE project_id = ? AND parent_asset_id = ? AND asset_type = 'version'")
    .get(project.id, productId);
  assert.ok(versionRow, "指纹登记应产生版本子节点");
  assert.equal(versionRow.canonical_key, "2015");
  assert.equal(versionRow.original_input, "Tongda2000 MYOA 2015", "版本子节点保留完整原始横幅");

  // 补齐入口与技术组件，构成目标树：host → product → version/entry/component。
  const extra = await submitOps(s.base, worker, [
    { op: "register_asset", local_ref: "e1", asset_type: "entry",
      canonicalization_version: "asset-identity-v1", canonical_key: "/login", parent_asset_id: productId },
    { op: "register_asset", local_ref: "c1", asset_type: "component",
      canonicalization_version: "asset-identity-v1", canonical_key: "nginx", parent_asset_id: productId },
    { op: "register_asset", local_ref: "c2", asset_type: "component",
      canonicalization_version: "asset-identity-v1", canonical_key: "PHP", parent_asset_id: productId },
    { op: "register_asset", local_ref: "c3", asset_type: "component",
      canonicalization_version: "asset-identity-v1", canonical_key: "jQuery 3.x", parent_asset_id: productId },
  ]);
  assert.equal(extra.status, 200, JSON.stringify(extra.body));

  const { readAssetTree } = await import("../lib/store/asset-tree.mjs");
  const tree = await readAssetTree({ dataDir: s.dataDir }, { projectId: project.id });
  assert.equal(tree.roots.length, 1, "只有一台主机根节点");
  const hostNode = tree.roots[0];
  assert.equal(hostNode.canonical_key, "http://oa.jou.edu.cn");
  const products = hostNode.children.filter((node) => node.asset_type === "product");
  assert.equal(products.length, 1, `主机下应只有一个产品节点：${JSON.stringify(hostNode.children.map((c) => [c.asset_type, c.canonical_key]))}`);
  const productNode = products[0];
  assert.equal(productNode.id, productId);
  const versions = productNode.children.filter((node) => node.asset_type === "version");
  const entries = productNode.children.filter((node) => node.asset_type === "entry");
  const components = productNode.children.filter((node) => node.asset_type === "component");
  assert.deepEqual(versions.map((node) => node.canonical_key), ["2015"]);
  assert.deepEqual(entries.map((node) => node.canonical_key), ["/login"]);
  assert.deepEqual(components.map((node) => node.canonical_key), ["nginx", "PHP", "jQuery 3.x"]);
  assert.deepEqual(productNode.groups, {
    versions: versions.map((node) => node.id),
    entries: entries.map((node) => node.id),
    components: components.map((node) => node.id),
    products: [],
    hosts: [],
    related: [],
  });
  await closeStore({ dataDir: s.dataDir });
});

test("资产重复登记复用节点、追加别名与事实来源且域层统一校验父类型", async (t) => {
  const s = await startServer();
  t.after(async () => {
    await s.close();
    rmSync(s.dataDir, { recursive: true, force: true });
  });
  const project = await createProject(s.base, "资产事实追加项目");
  const worker = workerSession(project.id, "w-facts");
  const hostRes = await submitOps(s.base, worker, [
    { op: "register_service_asset", local_ref: "host1", url: "http://oa.facts.test", asset_type: "host" },
  ]);
  assert.equal(hostRes.status, 200, JSON.stringify(hostRes.body));
  const hostId = hostRes.body.ids.host1;

  const first = await submitOps(s.base, worker, [
    { op: "append_observation", local_ref: "obs1", statement: "首页指纹：5984 字节，GBK" },
    {
      op: "register_asset", local_ref: "product1", asset_type: "product",
      canonicalization_version: "asset-identity-v1", canonical_key: "Tongda2000 MYOA 2015",
      original_input: "Tongda2000 MYOA 2015", parent_asset_id: hostId,
      facts: [{ kind: "fingerprint", value: "首页响应 5984B；sha256=dc2ca366…c21", source_ref: "obs1" }],
    },
  ]);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const productId = first.body.ids.product1;
  const observationId = first.body.ids.obs1;

  const duplicate = await submitOps(s.base, worker, [{
    op: "register_asset", local_ref: "product2", asset_type: "product",
    canonicalization_version: "asset-identity-v1", canonical_key: "通达OA V11.5",
    original_input: "通达OA V11.5", parent_asset_id: hostId,
    facts: [
      { kind: "fingerprint", value: "首页响应 5984B；sha256=dc2ca366…c21", source_ref: observationId },
      { kind: "attribute", value: "精确版本未确认；候选 V11.5±", source_ref: observationId },
    ],
  }]);
  assert.equal(duplicate.status, 200, JSON.stringify(duplicate.body));
  assert.equal(duplicate.body.ids.product2, productId, "相同产品族返回原有资产编号");

  const store = await getStore({ dataDir: s.dataDir });
  const product = store.db.prepare("SELECT original_input FROM assets WHERE id = ?").get(productId);
  assert.equal(product.original_input, "Tongda2000 MYOA 2015", "首次原始输入不被后续登记覆盖");
  const facts = store.db.prepare(`SELECT fact_kind, fact_value, source_ref FROM asset_facts
    WHERE project_id = ? AND asset_id = ? ORDER BY created_seq, id`).all(project.id, productId);
  assert.equal(facts.length, 3, "相同事实去重，新别名与新结论追加保存");
  assert.ok(facts.some((fact) => fact.fact_kind === "alias" && fact.fact_value === "通达OA V11.5"));
  assert.ok(facts.some((fact) => fact.fact_kind === "fingerprint" && fact.source_ref === observationId));
  assert.ok(facts.some((fact) => fact.fact_kind === "attribute" && /候选 V11.5/.test(fact.fact_value)));
  assert.equal(store.db.prepare("SELECT COUNT(*) AS count FROM assets WHERE project_id = ? AND asset_type = 'product' AND merged_into IS NULL")
    .get(project.id).count, 1);
  const { readAssetNode } = await import("../lib/store/asset-tree.mjs");
  const detail = await readAssetNode({ dataDir: s.dataDir }, { projectId: project.id, assetId: productId });
  assert.equal(detail.facts.length, 3);
  assert.ok(detail.evidence_observations.some((observation) => observation.id === observationId));

  const component = await submitOps(s.base, worker, [{
    op: "register_asset", local_ref: "component1", asset_type: "component",
    canonicalization_version: "asset-identity-v1", canonical_key: "nginx", parent_asset_id: productId,
  }]);
  assert.equal(component.status, 200, JSON.stringify(component.body));
  const invalidParent = await submitOps(s.base, worker, [{
    op: "register_asset", asset_type: "product", canonicalization_version: "asset-identity-v1",
    canonical_key: "错误挂接", parent_asset_id: component.body.ids.component1,
  }]);
  assert.equal(invalidParent.status, 400);
  assert.equal(invalidParent.body.code, "BAD_REQUEST");
  await store.runSerial((db) => db.prepare(`INSERT INTO asset_tree_migration
    (project_id, asset_id, status, target_asset_id, candidate_ids, reason, created_at)
    VALUES (?, ?, 'review', NULL, '[]', '缺少唯一产品父节点', ?)`)
    .run(project.id, component.body.ids.component1, new Date().toISOString()));
  const { readAssetTree } = await import("../lib/store/asset-tree.mjs");
  const tree = await readAssetTree({ dataDir: s.dataDir }, { projectId: project.id });
  assert.equal(tree.stats.migration_review, 1);
  const visibleComponent = tree.roots[0].children.find((node) => node.id === productId)
    .children.find((node) => node.id === component.body.ids.component1);
  assert.equal(visibleComponent.migration_review.reason, "缺少唯一产品父节点");
  await closeStore({ dataDir: s.dataDir });
});
