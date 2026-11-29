/** Worker asset registration path tests. */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createProject, closeStore, getStore } from "@deepseek-ai/exploration-domain/lib/store/record-service.mjs";
import { issueSession } from "@deepseek-ai/exploration-domain/lib/store/sessions.mjs";
import { WIRED_ENTRIES } from "../lib/roles/entries.mjs";

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "sorne-runtime-assets-"));
}

test("Worker 同批登记观察和产品：复用父树节点并把事实来源解析成正式编号", async () => {
  const dataDir = makeTempDir();
  const pctx = { dataDir, logger: { info() {}, warn() {}, error() {} } };
  const created = await createProject(pctx, {
    actor: "test",
    name: "Worker 资产登记",
    task: "检查经授权的 OA 目标及其技术栈",
  });
  const session = issueSession({
    project_id: created.project.id,
    actor: "worker-test",
    role: "worker",
    ttl_ms: 60_000,
  });
  const tool = WIRED_ENTRIES.find((entry) => entry.name === "submit_findings");
  assert.ok(tool);
  const service = { pctx };
  const binding = { session, attemptId: undefined };

  try {
    const first = await tool.execute({
      note: "首页指纹和产品识别",
      register_service_asset: { url: "http://oa.runtime.test", asset_type: "host" },
      append_observation: { statement: "OA 登录页响应为 5984B GBK" },
      register_asset: {
        asset_type: "product",
        canonical_key: "Tongda2000 MYOA 2015",
        evidence_ref: "obs1",
        facts: [{ kind: "fingerprint", value: "首页响应 5984B；GBK", source_ref: "obs1" }],
      },
    }, { service, binding });

    const hostId = first.ids.svc1;
    const productId = first.ids.asset1;
    assert.ok(hostId);
    assert.ok(productId);
    const store = await getStore(pctx);
    const firstTree = await import("@deepseek-ai/exploration-domain/lib/store/asset-tree.mjs");
    const tree = await firstTree.readAssetTree(pctx, { projectId: created.project.id });
    const host = tree.roots.find((node) => node.id === hostId);
    assert.ok(host, "同批新建主机保持树根");
    assert.equal(host.children.find((node) => node.id === productId)?.canonical_key, "通达OA");
    const observationId = first.ids.obs1;
    assert.ok(observationId);

    const second = await tool.execute({
      note: "补充同一产品的版本判断",
      register_asset: {
        asset_type: "product",
        canonical_key: "通达OA V11.5",
        evidence_ref: observationId,
        facts: [{ kind: "attribute", value: "版本候选 V11.5±", source_ref: observationId }],
      },
    }, { service, binding });
    assert.equal(second.ids.asset1, productId, "同父同产品族沿用原编号");

    const facts = await store.runSerial((db) => db.prepare(`SELECT fact_kind, fact_value, source_ref FROM asset_facts
      WHERE project_id = ? AND asset_id = ? ORDER BY created_seq`).all(created.project.id, productId));
    assert.ok(facts.some((fact) => fact.fact_kind === "fingerprint" && fact.source_ref === observationId));
    assert.ok(facts.some((fact) => fact.fact_kind === "alias" && fact.fact_value === "通达OA V11.5"));
    assert.ok(facts.some((fact) => fact.fact_kind === "attribute" && fact.source_ref === observationId));

    const versions = await store.runSerial((db) => db.prepare(`SELECT canonical_key FROM assets
      WHERE project_id = ? AND parent_asset_id = ? AND asset_type = 'version' AND merged_into IS NULL
      ORDER BY canonical_key`).all(created.project.id, productId));
    assert.deepEqual(versions.map(({ canonical_key }) => canonical_key), ["2015", "V11.5"]);
  } finally {
    await closeStore(pctx);
    rmSync(dataDir, { recursive: true, force: true });
  }
});
