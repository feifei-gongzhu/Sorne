/**
 * 项目共享凭据池（credentials.mjs）与独立 PoC 复验闭环（Option A）单元测试。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

import {
  closeStore,
  createProject,
  getStore,
  submit,
} from "../lib/store/record-service.mjs";
import {
  deleteCredential,
  listCredentials,
  maskSecret,
  renderCredentialsBlock,
  resolveCredentialHeaders,
  saveCredential,
  updateCredentialStatus,
} from "../lib/store/credentials.mjs";
import {
  DEFAULT_VERIFICATION_POLICY,
  requestVerification,
  submitVerificationResult,
} from "../lib/store/verification.mjs";
import { makeTempDir } from "./helpers.mjs";

const QUIET = { info: () => {}, warn: () => {}, error: () => {} };

async function withProject(fn) {
  const dir = makeTempDir("dsh-cred-test-");
  const pctx = { dataDir: dir, logger: QUIET };
  try {
    const { project } = await createProject(pctx, { actor: "user", name: "cred-test" });
    await fn(pctx, project.id);
  } finally {
    closeStore(pctx);
    rmSync(dir, { recursive: true, force: true });
  }
}

test("credentials: save, upsert, maskSecret, list ordering, status update, delete", async () => {
  await withProject(async (pctx, projectId) => {
    assert.match(maskSecret("cookie", { cookie: "PHPSESSID=abcdef1234567890" }), /^PHPSESSID=abcd••••890$/);
    assert.match(maskSecret("bearer", { token: "eyJhbGciOiJIUzI1NiJ9.payload" }), /^Bearer eyJh••••oad$/);

    const c1 = await saveCredential(pctx, {
      projectId,
      actor: "worker-1",
      kind: "cookie",
      label: "普通用户会话",
      targetOrigin: "http://target.local:8080/login",
      privilegeLevel: "user",
      secret: { cookie: "PHPSESSID=user12345678" },
      notes: "普通登录获取",
    });
    assert.equal(c1.updated, false);
    assert.equal(c1.credential.target_origin, "http://target.local:8080");
    assert.equal(c1.credential.secret, undefined);

    const c2 = await saveCredential(pctx, {
      projectId,
      actor: "worker-2",
      kind: "bearer",
      label: "管理员 JWT",
      targetOrigin: "http://target.local:8080",
      privilegeLevel: "admin",
      secret: { token: "admin-jwt-token-987654" },
    });
    assert.equal(c2.updated, false);

    // 幂等更新同 (project_id, target_origin, kind, label)
    const c1Updated = await saveCredential(pctx, {
      projectId,
      actor: "worker-1",
      kind: "cookie",
      label: "普通用户会话",
      targetOrigin: "http://target.local:8080",
      privilegeLevel: "user",
      secret: { cookie: "PHPSESSID=refreshed999999" },
    });
    assert.equal(c1Updated.updated, true);
    assert.equal(c1Updated.credential.id, c1.credential.id);

    // 列表按活跃优先、高权限优先排序
    const listed = await listCredentials(pctx, { projectId });
    assert.equal(listed.counts.total, 2);
    assert.equal(listed.counts.active, 2);
    assert.equal(listed.credentials[0].id, c2.credential.id);
    assert.equal(listed.credentials[0].secret, undefined);

    // includeSecret=true 时返回明文对象
    const withSecret = await listCredentials(pctx, { projectId, includeSecret: true });
    assert.equal(withSecret.credentials[0].secret.token, "admin-jwt-token-987654");

    // 提示词渲染包含活跃凭据且不含明文
    const store = await getStore(pctx);
    const block = renderCredentialsBlock(store.db, { projectId });
    assert.ok(block.includes(c2.credential.id));
    assert.ok(!block.includes("admin-jwt-token-987654"));

    // 状态切换与删除
    const expired = await updateCredentialStatus(pctx, {
      projectId,
      credentialId: c1.credential.id,
      status: "expired",
    });
    assert.equal(expired.credential.status, "expired");

    const del = await deleteCredential(pctx, { projectId, credentialId: c1.credential.id });
    assert.equal(del.deleted, true);
    const afterDel = await listCredentials(pctx, { projectId });
    assert.equal(afterDel.counts.total, 1);
  });
});

test("credentials: resolveCredentialHeaders enforces same-origin and active status", async () => {
  await withProject(async (pctx, projectId) => {
    const { credential } = await saveCredential(pctx, {
      projectId,
      kind: "cookie",
      label: "OA 管理员",
      targetOrigin: "http://oa.local:8080",
      privilegeLevel: "admin",
      secret: { cookie: "SID=secret-session-value" },
    });

    // 同源注入成功
    const ok = await resolveCredentialHeaders(pctx, {
      projectId,
      credentialId: credential.id,
      targetUrl: "http://oa.local:8080/api/admin/users",
    });
    assert.equal(ok.headers.cookie, "SID=secret-session-value");

    // 跨主机拒绝（防止凭据泄露）
    await assert.rejects(
      () => resolveCredentialHeaders(pctx, {
        projectId,
        credentialId: credential.id,
        targetUrl: "http://evil.local/steal",
      }),
      (err) => err?.code === "SCOPE_DENIED",
    );

    // 过期凭据拒绝
    await updateCredentialStatus(pctx, { projectId, credentialId: credential.id, status: "expired" });
    await assert.rejects(
      () => resolveCredentialHeaders(pctx, {
        projectId,
        credentialId: credential.id,
        targetUrl: "http://oa.local:8080/api/admin/users",
      }),
      (err) => err?.code === "PRECONDITION_INVALID",
    );
  });
});

test("verifier loop (Option A): confirmed+pending cleared by supported and overturned by falsified", async () => {
  await withProject(async (pctx, projectId) => {
    const workerSession = { project_id: projectId, actor: "worker-1", role: "worker" };
    const verifierSession = { project_id: projectId, actor: "verifier-1", role: "verifier" };

    // Worker 报告两个漏洞：初始均为 status='confirmed', review='pending'
    const sub1 = await submit(pctx, {
      session: workerSession,
      envelope: {
        submission_id: "cmd-vuln-1",
        operations: [
          {
            op: "append_observation",
            statement: "payload ' OR 1=1-- 返回全量用户列表",
          },
          {
            op: "report_vulnerability",
            category: "SQL 注入",
            severity: "high",
            location: "http://target.local/api/user?id=1",
            impact: "可拖库",
            evidence: "payload ' OR 1=1-- 返回全量用户",
          },
        ],
      },
    });
    const vuln1Id = sub1.accepted_operations[1].id;

    const sub2 = await submit(pctx, {
      session: workerSession,
      envelope: {
        submission_id: "cmd-vuln-2",
        operations: [
          {
            op: "append_observation",
            statement: "未登录访问 /admin/export 返回 200",
          },
          {
            op: "report_vulnerability",
            category: "未授权访问",
            severity: "medium",
            location: "http://target.local/admin/export",
            impact: "可导出数据",
            evidence: "返回 200",
          },
        ],
      },
    });
    const vuln2Id = sub2.accepted_operations[1].id;

    const store = await getStore(pctx);
    const v1Before = store.db.prepare("SELECT status, review FROM vulnerabilities WHERE id = ?").get(vuln1Id);
    assert.equal(v1Before.status, "confirmed");
    assert.equal(v1Before.review, "pending");

    // 1. 独立 verifier 复验 supported → 清除 review='clear'，保留 confirmed
    const req1 = await requestVerification(pctx, {
      session: { project_id: projectId, actor: "scheduler", role: "runtime" },
      input: {
        subject_id: vuln1Id,
        policy_id: DEFAULT_VERIFICATION_POLICY.id,
        policy_version: DEFAULT_VERIFICATION_POLICY.version,
        conditions: ["trigger=auto_poc_verification"],
        auto_poc_replay: true,
      },
    });
    const res1 = await submitVerificationResult(pctx, {
      session: verifierSession,
      input: {
        job_id: req1.job.id,
        verifier_kind: "llm_agent",
        verifier_identity: "verifier-1",
        outcome: "supported",
        claim_revision: req1.job.claim_revision,
        reviewed_evidence_revision: req1.job.expected.evidence_revision,
        expected_state_version: req1.job.expected.state_version,
        expected_assessment_epoch: req1.job.expected.assessment_epoch,
        policy_version: req1.job.policy_version,
        reviewed_manifest_id: req1.job.evidence_manifest_id,
        checks: [{ name: "evidence_reviewed", passed: true, note: "独立重放 PoC 稳定返回全量用户" }],
      },
    });
    assert.equal(res1.decision, "applied");
    const v1After = store.db.prepare("SELECT status, review FROM vulnerabilities WHERE id = ?").get(vuln1Id);
    assert.equal(v1After.status, "confirmed");
    assert.equal(v1After.review, "clear");

    // 2. 独立 verifier 复验 falsified → 推翻 confirmed 为 falsified
    const req2 = await requestVerification(pctx, {
      session: { project_id: projectId, actor: "scheduler", role: "runtime" },
      input: {
        subject_id: vuln2Id,
        policy_id: DEFAULT_VERIFICATION_POLICY.id,
        policy_version: DEFAULT_VERIFICATION_POLICY.version,
        conditions: ["trigger=auto_poc_verification"],
        auto_poc_replay: true,
      },
    });
    const res2 = await submitVerificationResult(pctx, {
      session: verifierSession,
      input: {
        job_id: req2.job.id,
        verifier_kind: "llm_agent",
        verifier_identity: "verifier-1",
        outcome: "falsified",
        claim_revision: req2.job.claim_revision,
        reviewed_evidence_revision: req2.job.expected.evidence_revision,
        expected_state_version: req2.job.expected.state_version,
        expected_assessment_epoch: req2.job.expected.assessment_epoch,
        policy_version: req2.job.policy_version,
        reviewed_manifest_id: req2.job.evidence_manifest_id,
        checks: [{ name: "evidence_reviewed", passed: true, note: "独立重放返回 302 跳转登录页，无未授权导出" }],
        overturn: true,
      },
    });
    assert.equal(res2.decision, "applied");
    const v2After = store.db.prepare("SELECT status, review FROM vulnerabilities WHERE id = ?").get(vuln2Id);
    assert.equal(v2After.status, "falsified");
  });
});
