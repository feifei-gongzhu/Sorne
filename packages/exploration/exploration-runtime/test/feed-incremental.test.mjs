/**
 * 主群增量读取：多页排空、断线续传、筛选游标不串。
 *
 * 对应 v1.2 第 1 条验收的数据面：前端按 after 游标增量拉取，超过一页时连续
 * 排空；同一 after 重放不丢不重；切换 role/actor 筛选后从新视图的边界重新开始。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { boot } from "@deepseek-ai/dsh-app-boot";
import { createUserMessage } from "@deepseek-ai/exploration-domain/lib/store/messages.mjs";
import { projectFeed } from "@deepseek-ai/exploration-domain/lib/store/feed.mjs";
import { handleExplorationRequest } from "../lib/http.mjs";

import { makeTempDir, removeTempDir } from "./helpers.mjs";

const PROOF_CONFIG = fileURLToPath(new URL("./profile/proof.patch.yml", import.meta.url));

async function readPage(service, projectId, params) {
  const result = await handleExplorationRequest({
    service,
    api: service.api,
    method: "GET",
    pathname: `/api/exploration/projects/${projectId}/feed`,
    query: new URLSearchParams(params),
  });
  return result;
}

test("主群增量：超过一页连续排空，重放同游标不丢不重，筛选互不串", async (t) => {
  const home = makeTempDir("exploration-feed-inc-");
  t.after(() => removeTempDir(home));
  process.env.DSH_HOME = home;

  const ctx = await boot("exploration-feed-inc", PROOF_CONFIG, [], (hostCtx) => {
    hostCtx.provide("profileContext", { name: "exploration-feed-inc", dir: join(home, "profiles", "exploration-feed-inc"), home, cwd: process.cwd() });
  });

  try {
    const service = ctx.exploration;
    const { project } = await service.domain.createProject({
      actor: "inc-1",
      name: "增量读取",
      requirement: { goal: "验证主群增量", scope: "", deliverables: "" },
    });
    for (let i = 0; i < 60; i += 1) {
      await createUserMessage(service.pctx, {
        projectId: project.id,
        actor: "user",
        content: `增量消息 ${i}`,
      });
    }
    await projectFeed(service.pctx, { projectId: project.id, limit: 1000 });

    const seen = [];
    let after = 0;
    let pages = 0;
    for (;;) {
      const page = await readPage(service, project.id, { after: String(after), limit: "20" });
      assert.equal(page.status, 200);
      pages += 1;
      seen.push(...page.body.entries.map((entry) => entry.id));
      after = page.body.scanned_through;
      if (!page.body.has_more || pages > 10) break;
    }
    // 建项四字段会额外落一条初始用户消息（建项即开工），因此总数是 60 + 1。
    const expected = 61;
    assert.ok(pages >= 3, `60+ 条应跨多页：${pages}`);
    assert.equal(seen.length, new Set(seen).size, "跨页不得重复");
    assert.equal(seen.length, expected, `跨页不得丢记录：${seen.length}（期望 ${expected}）`);

    // 断线重连：同一个 after 重放，返回同一批（不丢、不重复）。
    const firstPage = await readPage(service, project.id, { after: "0", limit: "20" });
    const replay = await readPage(service, project.id, { after: "0", limit: "20" });
    assert.deepEqual(
      replay.body.entries.map((entry) => entry.id),
      firstPage.body.entries.map((entry) => entry.id),
      "重放同游标应返回相同顺序",
    );

    // 筛选：切到 worker（无记录）→ 空结果且扫描边界推进；切回全部从 0 重新开始。
    const workerPage = await readPage(service, project.id, { after: "0", limit: "20", role: "worker" });
    assert.equal(workerPage.body.entries.length, 0);
    assert.ok(workerPage.body.scanned_through > 0, "空结果也应推进扫描边界");
    const allAgain = await readPage(service, project.id, { after: "0", limit: "20" });
    assert.equal(allAgain.body.entries.length, 20, "切回全部应从新视图边界重新读取");
    assert.ok(allAgain.body.entries.every((entry) => entry.kind === "user.message"));
  } finally {
    await ctx.fiber.dispose();
  }
});
