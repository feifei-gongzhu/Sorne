/**
 * register_asset 的「框架提示」：entry 上挂了框架指纹时，warnings 要提醒补建 component。
 *
 * 回归背景：PRJ-0009 的资产测绘意图没点名「技术组件」，worker 把 11 条 Yii2 指纹
 * 全写进 entry 的 facts，前端「技术栈」只读 component，界面永远看不到。
 * PRJ-0008 的同类意图点名了，worker 就建了 A-0110。这里确保系统自己会提醒。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { withTestServer } from "./helpers.mjs";
import { issueSession } from "../lib/store/sessions.mjs";

function session(projectId, role = "worker") {
  return issueSession({ project_id: projectId, actor: `${role}-hint`, role });
}

async function call(base, method, path, { body, session: s } = {}) {
  const headers = { origin: base };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (s) headers["x-sorne-session"] = s.session_token;
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
  return { status: res.status, body: json };
}

/** 建项目 + 一个 product 父节点，返回 { projectId, productId }。 */
async function setupProduct(base, name) {
  const project = (await call(base, "POST", "/sorne/projects", {
    body: { name },
    session: issueSession({ project_id: "bootstrap", actor: "user-hint", role: "user" }),
  })).body.project;
  const w = session(project.id, "worker");
  const product = await call(base, "POST", "/sorne/submissions", {
    session: w,
    body: {
      submission_id: `hint-product-${project.id}`,
      operations: [{
        op: "register_asset", local_ref: "prod", asset_type: "product",
        canonicalization_version: "asset-identity-v1", canonical_key: "通达OA",
      }],
    },
  });
  assert.equal(product.status, 200, JSON.stringify(product.body));
  return { projectId: project.id, productId: product.body.ids.prod, worker: w };
}

test("entry 的 facts 提到 Yii2 → warnings 提示另建 component", async () => {
  await withTestServer(async (s) => {
    const { productId, worker: w } = await setupProduct(s.base, "框架提示");

    const entry = await call(s.base, "POST", "/sorne/submissions", {
      session: w,
      body: {
        submission_id: "hint-entry",
        operations: [{
          op: "register_asset",
          local_ref: "e1",
          asset_type: "entry",
          canonicalization_version: "asset-identity-v1",
          canonical_key: "/general/appbuilder/ (应用构建器)",
          parent_asset_id: productId,
          facts: [{
            kind: "fingerprint",
            value: "Yii2 应用（错误页为 Yii 原生 #400/#404 视图，下发 _csrf cookie）",
          }],
        }],
      },
    });
    assert.equal(entry.status, 200, JSON.stringify(entry.body));
    const warnings = entry.body.warnings ?? [];
    assert.ok(
      warnings.some((text) => text.includes("component") && /Yii2/i.test(text)),
      `应提示补建 component，实际 warnings=${JSON.stringify(warnings)}`,
    );
  });
});

test("入口键名里带框架名也触发；无框架迹象时不打扰", async () => {
  await withTestServer(async (s) => {
    const { productId, worker: w } = await setupProduct(s.base, "框架提示2");

    const byKey = await call(s.base, "POST", "/sorne/submissions", {
      session: w,
      body: {
        submission_id: "hint2-key",
        operations: [{
          op: "register_asset", local_ref: "e1", asset_type: "entry",
          canonicalization_version: "asset-identity-v1",
          canonical_key: "/general/appbuilder/ (Laravel)",
          parent_asset_id: productId,
        }],
      },
    });
    assert.ok((byKey.body.warnings ?? []).some((text) => /Laravel/i.test(text)),
      "键名带框架名应提示");

    const plain = await call(s.base, "POST", "/sorne/submissions", {
      session: w,
      body: {
        submission_id: "hint2-plain",
        operations: [{
          op: "register_asset", local_ref: "e2", asset_type: "entry",
          canonicalization_version: "asset-identity-v1",
          canonical_key: "/static/images/",
          parent_asset_id: productId,
          facts: [{ kind: "attribute", value: "目录 403" }],
        }],
      },
    });
    assert.equal(
      (plain.body.warnings ?? []).filter((text) => text.includes("component")).length, 0,
      "无框架迹象不应提示补建 component",
    );
  });
});
