/**
 * 主群右详情列的数据面：意图 / 复核 / 记录（证据）三个读取端点。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { boot } from "@deepseek-ai/dsh-app-boot";
import { storeBlob } from "@deepseek-ai/exploration-domain/lib/store/evidence.mjs";
import { handleExplorationRequest } from "../lib/http.mjs";

import { makeTempDir, removeTempDir } from "./helpers.mjs";

const PROOF_CONFIG = fileURLToPath(new URL("./profile/proof.patch.yml", import.meta.url));

test("详情读取：意图 / 复核（含 checks 解析）/ 证据记录 / 缺失 404", async (t) => {
  const home = makeTempDir("exploration-details-home-");
  t.after(() => removeTempDir(home));
  process.env.DSH_HOME = home;

  const ctx = await boot("exploration-details", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", { name: "exploration-details", dir: join(home, "profiles", "exploration-details"), home, cwd: process.cwd() });
  });

  try {
    const service = ctx.exploration;
    const store = await service.ready;
    const { project } = await service.domain.createProject({ actor: "d1", name: "详情", scopeRules: { deny: [] } });
    const now = new Date().toISOString();

    await store.runSerial((db) => {
      db.prepare(
        `INSERT INTO intents (id, project_id, goal_id, question, rationale, kind, target_asset_ids,
           basis_refs, prerequisite_refs, scope_revision, condition_requirements, success_criteria,
           deliverables, priority, budget, resume_conditions, status, state_version, plan_revision,
           created_at, created_by, created_seq, updated_seq)
         VALUES ('I-DETAIL-1', ?, NULL, '查看详情的问题', '', 'collect', '[]', '[]', '[]', NULL, '[]', '完成条件',
                 '[]', 5, '{}', '[]', 'queued', 3, 'r1', ?, 'seed', 1, 0)`,
      ).run(project.id, now);
      db.prepare(
        `INSERT INTO evidence_manifests (id, project_id, subject_id, subject_kind, claim_revision,
           policy_version, evidence_revision, members, conditions, content_hash, created_at, created_by, created_seq)
         VALUES ('MAN-DETAIL-1', ?, 'H-DETAIL-1', 'hypothesis', 1, 'v1', 1, '[]', '[]', 'hash-1', ?, 'seed', 1)`,
      ).run(project.id, now);
      db.prepare(
        `INSERT INTO verification_jobs (id, project_id, subject_id, subject_kind, claim_revision,
           policy_id, policy_version, expected_state_version, expected_evidence_revision,
           expected_assessment_epoch, requested_by, status, dedup_key, created_at, created_by, created_seq)
         VALUES ('VER-DETAIL-1', ?, 'H-DETAIL-1', 'hypothesis', 1, 'default-verification', 'v1', 1, 1, 1,
                 'runtime-1', 'completed', 'dedup-1', ?, 'seed', 1)`,
      ).run(project.id, now);
      db.prepare(
        `INSERT INTO verification_results (id, project_id, job_id, subject_id, claim_revision,
           verifier_identity, verifier_kind, policy_version, reviewed_manifest_id, reviewed_evidence_revision,
           expected_state_version, expected_assessment_epoch, outcome, checks, supporting_refs, opposing_refs,
           limitations, suggested_followups, applied, created_at, created_by, created_seq)
         VALUES ('VR-DETAIL-1', ?, 'VER-DETAIL-1', 'H-DETAIL-1', 1, 'verifier-1', 'llm_agent', 'v1',
                 'MAN-DETAIL-1', 1, 1, 1, 'supported', '[{"name":"evidence_reviewed","passed":true}]',
                 '[]', '[]', '未做生产核对', '[]', 1, ?, 'seed', 2)`,
      ).run(project.id, now);
    });

    const blob = await storeBlob(service.pctx, {
      projectId: project.id,
      bytes: Buffer.from("evidence bytes"),
      representation: "raw_body",
      sourceKind: "worker_upload",
      actor: "seed",
    });
    const blobId = blob.blob_id ?? blob.id;

    const invoke = (method, pathname, query = {}) => handleExplorationRequest({
      service, api: service.api, method,
      pathname: `/api/exploration${pathname}`,
      query: new URLSearchParams(query), body: {},
    });

    const intent = await invoke("GET", "/intents/I-DETAIL-1", { project: project.id });
    assert.equal(intent.status, 200);
    assert.equal(intent.body.intent.state_version, 3);
    assert.match(intent.body.intent.question, /查看详情/);

    const verification = await invoke("GET", "/verifications/VER-DETAIL-1", { project: project.id });
    assert.equal(verification.status, 200);
    assert.equal(verification.body.job.status, "completed");
    assert.equal(verification.body.result.outcome, "supported");
    assert.equal(verification.body.result.applied, 1);
    assert.ok(Array.isArray(verification.body.result.checks), "checks 应解析为数组");
    assert.equal(verification.body.result.checks[0].name, "evidence_reviewed");

    const record = await invoke("GET", `/records/${blobId}`, { project: project.id });
    assert.equal(record.status, 200, `证据记录应可读：${JSON.stringify(record.body).slice(0, 200)}`);

    const missing = await invoke("GET", "/intents/I-NOPE", { project: project.id });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, "NOT_FOUND");
  } finally {
    await ctx.fiber.dispose();
  }
});
