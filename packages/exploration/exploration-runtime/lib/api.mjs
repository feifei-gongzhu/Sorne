/**
 * T23/T24 —— 项目主群 API 面（传输无关；可映射到原生 IPC / RPC / 同源 HTTP，报告 §10）。
 *
 * 能力：
 *   - feed：游标分页查询（过滤空结果推进 scanned_through）；
 *   - sendMessage：用户消息写入，`clientMessageId` 幂等（同键同载荷返回原消息，
 *     同键异载荷 IDEMPOTENCY_KEY_REUSED，§10）；
 *   - readPosition / markRead：用户阅读位置（只前进）；
 *   - subscribe：增量订阅 AsyncIterable（upsert / heartbeat / reset）；
 *   - runEvents：某次角色运行的可见事件流（委托 NativeAgentAdapter.events，游标=seq）。
 *
 * 这里不做传输层：宿主以 HTTP/IPC 适配同一组函数，避免把业务语义绑到某一种传输。
 */
import { createHash } from "node:crypto";

import { getStore } from "@deepseek-ai/exploration-domain/lib/store/record-service.mjs";
import { createUserMessage, getMessage } from "@deepseek-ai/exploration-domain/lib/store/messages.mjs";
import {
  markFeedRead,
  projectFeed,
  readFeed,
  readFeedReadPosition,
} from "@deepseek-ai/exploration-domain/lib/store/feed.mjs";
import { apiError } from "@deepseek-ai/exploration-domain/lib/errors.mjs";

function hashRequest(payload) {
  return createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @param {{ service: object, adapter: object, intervalMs?: number }} input
 */
export function createProjectApi({ service, adapter, intervalMs = 1_000 } = {}) {
  if (!service || !adapter) throw new Error("createProjectApi: 需要 service 与 adapter");
  const pctx = service.pctx;

  async function store() {
    return getStore(pctx);
  }

  return {
    /** 投影一轮（宿主维护循环或测试显式调用）。 */
    async project(projectId) {
      return projectFeed(pctx, { projectId });
    },

    async feed(projectId, { after = 0, limit = 50, kinds = null, role = null, actor = null, since = null, until = null, importantOnly = false, tail = false, before = null } = {}) {
      // tail 必须透传：readFeed 的 tail 分支取「最近 limit 条」（DESC 取再翻正），
      // 不传就会退回按 feed_seq ASC 从最旧一条爬起——前端首屏因此要轮询几十页
      // 才能追到最新，表现为「刷新后从第 78 条一路跳到最新」。
      // before 用于「加载更早」：取 feed_seq < before 的最后一页。
      return readFeed(pctx, { projectId, after, limit, kinds, role, actor, since, until, importantOnly, tail, before });
    },

    /**
     * 发用户消息（幂等）：先登记回执再落消息；同 clientMessageId 重放返回原消息。
     * @returns {{ message: object, deduplicated: boolean }}
     */
    async sendMessage({ projectId, userId = "user", content, clientMessageId = null, refs = null } = {}) {
      if (typeof content !== "string" || !content.trim()) {
        throw apiError("BAD_REQUEST", "消息内容不得为空");
      }
      const commandId = clientMessageId ?? null;
      const requestHash = hashRequest({ projectId, userId, content, refs });
      const db = await store();

      if (commandId) {
        const existing = await db.runSerial((sql) => sql
          .prepare("SELECT * FROM api_command_receipts WHERE command_id = ?").get(commandId));
        if (existing) {
          if (existing.request_hash !== requestHash) {
            throw apiError("IDEMPOTENCY_KEY_REUSED", "相同 client_message_id 携带不同载荷", {
              command_id: commandId,
              business_ref: existing.business_ref,
            });
          }
          const original = existing.business_ref
            ? await getMessage(pctx, { projectId, messageId: existing.business_ref })
            : null;
          return { message: original?.message ?? original, deduplicated: true };
        }
      }

      const created = await createUserMessage(pctx, { projectId, actor: userId, content, refs: refs ?? undefined });
      if (commandId) {
        await db.runSerial((sql) => sql
          .prepare(
            `INSERT INTO api_command_receipts (command_id, project_id, kind, business_ref, request_hash, created_at)
             VALUES (?, ?, 'user_message', ?, ?, ?)`,
          )
          .run(commandId, projectId, created.message.id, requestHash, new Date().toISOString()));
      }
      // 新消息即刻投影，保证调用方返回后即可在 feed 看到（投影仍可重复执行）。
      await projectFeed(pctx, { projectId });
      return { message: created.message, deduplicated: false };
    },

    async readPosition(projectId, { userId = "user" } = {}) {
      return readFeedReadPosition(pctx, { userId, projectId });
    },

    async markRead(projectId, { userId = "user", seq } = {}) {
      return markFeedRead(pctx, { userId, projectId, seq });
    },

    /**
     * 增量订阅：先给游标之后已有的条目，再按 intervalMs 轮询；无新条目给 heartbeat。
     * 游标早于可用最早条目（投影重建/清理）时给 reset，客户端重建视图（§10）。
     * 调用方用 for await + break 结束（生成器 finally 清理计时器）。
     */
    async *subscribe(projectId, { after = 0, limit = 200, signal = null, interval = intervalMs } = {}) {
      let cursor = Number(after) || 0;
      try {
        const earliest = await (await store()).runSerial((sql) => sql
          .prepare("SELECT COALESCE(MIN(feed_seq), 1) AS n FROM feed_entries WHERE project_id = ?")
          .get(projectId).n);
        if (cursor > 0 && cursor + 1 < earliest) {
          const high = await (await store()).runSerial((sql) => sql
            .prepare("SELECT COALESCE(MAX(feed_seq), 0) AS n FROM feed_entries WHERE project_id = ?")
            .get(projectId).n);
          yield { type: "reset", cursor, high_watermark: high };
        }
        while (!signal?.aborted) {
          const page = await readFeed(pctx, { projectId, after: cursor, limit });
          if (page.entries.length > 0) {
            cursor = page.scanned_through;
            yield { type: "upsert", entries: page.entries, cursor };
            continue;
          }
          yield { type: "heartbeat", cursor, at: new Date().toISOString() };
          await sleep(interval);
        }
      } finally {
        // 无外部资源需要释放（轮询+生成器）；保留 finally 供后续接入推送时清理。
      }
    },

    /** 某次角色运行的可见事件流（游标=seq；seq 跳号抛错）。 */
    runEvents(runId, options = {}) {
      return adapter.events(runId, options);
    },
  };
}
