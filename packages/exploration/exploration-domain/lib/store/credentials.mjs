/**
 * 项目共享凭据 / 有效会话池（Credential / Session Pool）。
 *
 * 职责：
 *   - 项目内所有 Worker / Planner / Verifier 共享有效会话（Cookie / Bearer / Header / Basic / 账号）；
 *   - http_request 传 credential_id 时自动校验归属与目标主机一致，再注入请求头，避免跨主机泄露；
 *   - 新凭据入库发 credential.available Outbox 事件，前端提供可视化管理面。
 */
import { apiError } from "../errors.mjs";
import { EVENT_SCHEMA_VERSION, getStore } from "./record-service.mjs";
import { allocateEventSeq } from "./messages.mjs";

export const CREDENTIAL_KINDS = Object.freeze(["cookie", "bearer", "header", "basic", "account"]);
export const PRIVILEGE_LEVELS = Object.freeze(["anonymous", "low", "user", "admin", "root"]);
export const CREDENTIAL_STATUSES = Object.freeze(["active", "expired", "revoked"]);

const PRIVILEGE_RANK = Object.freeze({ root: 5, admin: 4, user: 3, low: 2, anonymous: 1 });

function allocateCredSeq(db, projectId) {
  db.prepare(
    "INSERT INTO id_sequences (project_id, kind, next_val) VALUES (?, ?, 2) ON CONFLICT(project_id, kind) DO NOTHING",
  ).run(projectId, "credential");
  const row = db
    .prepare("SELECT next_val AS n FROM id_sequences WHERE project_id = ? AND kind = ?")
    .get(projectId, "credential");
  db.prepare("UPDATE id_sequences SET next_val = ? WHERE project_id = ? AND kind = ?").run(
    row.n + 1,
    projectId,
    "credential",
  );
  return row.n;
}

function allocateCommitSeq(db, projectId) {
  const row = db.prepare("SELECT next_commit_seq AS n FROM projects WHERE id = ?").get(projectId);
  if (!row) throw apiError("NOT_FOUND", `项目不存在：${projectId}`);
  db.prepare("UPDATE projects SET next_commit_seq = ? WHERE id = ?").run(row.n + 1, projectId);
  return row.n;
}

function normalizeOrigin(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return "";
  try {
    const u = new URL(/^https?:\/\//i.test(text) ? text : `http://${text}`);
    return u.origin.toLowerCase();
  } catch {
    return text.toLowerCase();
  }
}

function maskString(value) {
  const text = String(value ?? "");
  if (text.length <= 6) return text ? "••••••" : "";
  return `${text.slice(0, 4)}••••${text.slice(-3)}`;
}

/** 生成用于界面/提示词的脱敏预览串，避免明文令牌直接倾倒。 */
export function maskSecret(kind, secret) {
  const s = secret && typeof secret === "object" ? secret : {};
  switch (kind) {
    case "cookie": {
      const raw = String(s.cookie ?? s.value ?? "");
      if (!raw) return "";
      return raw.split(";").map((pair) => {
        const idx = pair.indexOf("=");
        if (idx === -1) return maskString(pair.trim());
        const name = pair.slice(0, idx).trim();
        const val = pair.slice(idx + 1).trim();
        return `${name}=${maskString(val)}`;
      }).join("; ");
    }
    case "bearer":
      return `Bearer ${maskString(s.token ?? s.value ?? "")}`;
    case "header":
      return `${String(s.header_name ?? s.name ?? "Header")}: ${maskString(s.header_value ?? s.value ?? "")}`;
    case "basic":
    case "account": {
      const user = String(s.username ?? s.user ?? "");
      const pass = s.password ?? s.pass ?? "";
      return `${user || "(无用户名)"} / ${pass ? maskString(pass) : "(无口令)"}`;
    }
    default:
      return maskString(JSON.stringify(s));
  }
}

function parseSecret(raw) {
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function toView(row, { includeSecret = false } = {}) {
  if (!row) return null;
  const secret = parseSecret(row.secret_json);
  return {
    id: row.id,
    project_id: row.project_id,
    kind: row.kind,
    label: row.label,
    target_origin: row.target_origin,
    privilege_level: row.privilege_level,
    secret_preview: maskSecret(row.kind, secret),
    ...(includeSecret ? { secret } : {}),
    source_ref: row.source_ref ?? null,
    notes: row.notes ?? "",
    status: row.status,
    last_verified_at: row.last_verified_at ?? null,
    expires_at: row.expires_at ?? null,
    created_at: row.created_at,
    created_by: row.created_by,
    updated_at: row.updated_at,
  };
}

/**
 * 写入或刷新项目共享凭据（同 project_id + target_origin + kind + label 幂等更新）。
 */
export async function saveCredential(pctx, {
  projectId,
  actor = "worker",
  kind,
  label,
  targetOrigin = "",
  privilegeLevel = "user",
  secret = {},
  sourceRef = null,
  notes = "",
  expiresAt = null,
} = {}) {
  if (!projectId) throw apiError("BAD_REQUEST", "缺少 projectId");
  if (!CREDENTIAL_KINDS.includes(kind)) {
    throw apiError("BAD_REQUEST", `凭据类型 kind 允许：${CREDENTIAL_KINDS.join(" / ")}`);
  }
  const cleanLabel = String(label ?? "").trim();
  if (!cleanLabel) throw apiError("BAD_REQUEST", "凭据 label 不能为空（如 admin (priv=1)）");
  const priv = PRIVILEGE_LEVELS.includes(privilegeLevel) ? privilegeLevel : "user";
  const normOrigin = normalizeOrigin(targetOrigin);
  const cleanSecret = secret && typeof secret === "object" && !Array.isArray(secret) ? secret : { value: String(secret ?? "") };
  const secretJson = JSON.stringify(cleanSecret);

  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const now = new Date().toISOString();
    const commitSeq = allocateCommitSeq(db, projectId);
    const existing = db.prepare(
      `SELECT * FROM project_credentials
        WHERE project_id = ? AND target_origin = ? AND kind = ? AND label = ?`,
    ).get(projectId, normOrigin, kind, cleanLabel);

    let id;
    let updated = false;
    if (existing) {
      id = existing.id;
      updated = true;
      db.prepare(
        `UPDATE project_credentials
            SET privilege_level = ?, secret_json = ?, source_ref = COALESCE(?, source_ref),
                notes = ?, status = 'active', last_verified_at = ?, expires_at = ?, updated_at = ?
          WHERE id = ? AND project_id = ?`,
      ).run(priv, secretJson, sourceRef ?? null, String(notes ?? ""), now, expiresAt ?? null, now, id, projectId);
    } else {
      const seq = allocateCredSeq(db, projectId);
      id = `CRED-${projectId}-${String(seq).padStart(4, "0")}`;
      db.prepare(
        `INSERT INTO project_credentials
           (id, project_id, kind, label, target_origin, privilege_level, secret_json, source_ref,
            notes, status, last_verified_at, expires_at, created_at, created_by, updated_at, created_seq)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)`,
      ).run(
        id, projectId, kind, cleanLabel, normOrigin, priv, secretJson, sourceRef ?? null,
        String(notes ?? ""), now, expiresAt ?? null, now, String(actor || "worker"), now, commitSeq,
      );
    }

    const evtSeq = allocateEventSeq(db, projectId);
    db.prepare(
      `INSERT INTO outbox (event_id, project_id, commit_seq, event_index, event_type,
         subject_ids, changed_fields, cause_refs, producer_id, schema_version, payload,
         delivery_status, delivery_attempts, created_at)
       VALUES (?, ?, ?, 1, 'credential.available', ?, '[]', ?, ?, ?, ?, 'pending', 0, ?)`,
    ).run(
      `EVT-${projectId}-${String(evtSeq).padStart(6, "0")}`,
      projectId,
      commitSeq,
      JSON.stringify([id]),
      JSON.stringify(sourceRef ? [sourceRef] : []),
      String(actor || "worker"),
      EVENT_SCHEMA_VERSION,
      JSON.stringify({
        credential_id: id,
        kind,
        label: cleanLabel,
        target_origin: normOrigin,
        privilege_level: priv,
        updated,
      }),
      now,
    );

    const row = db.prepare("SELECT * FROM project_credentials WHERE id = ?").get(id);
    return { updated, credential: toView(row, { includeSecret: false }) };
  });
}

/** 列出项目凭据池（默认按活跃优先、高权限优先排序）。 */
export async function listCredentials(pctx, { projectId, status = null, includeSecret = false } = {}) {
  if (!projectId) throw apiError("BAD_REQUEST", "缺少 projectId");
  const store = await getStore(pctx);
  const rows = status && CREDENTIAL_STATUSES.includes(status)
    ? store.db.prepare("SELECT * FROM project_credentials WHERE project_id = ? AND status = ? ORDER BY updated_at DESC").all(projectId, status)
    : store.db.prepare("SELECT * FROM project_credentials WHERE project_id = ? ORDER BY updated_at DESC").all(projectId);
  const sorted = [...rows].sort((a, b) => {
    const aActive = a.status === "active" ? 1 : 0;
    const bActive = b.status === "active" ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    const rankDiff = (PRIVILEGE_RANK[b.privilege_level] ?? 0) - (PRIVILEGE_RANK[a.privilege_level] ?? 0);
    if (rankDiff !== 0) return rankDiff;
    return String(b.updated_at).localeCompare(String(a.updated_at));
  });
  return {
    project_id: projectId,
    counts: {
      active: rows.filter((r) => r.status === "active").length,
      expired: rows.filter((r) => r.status === "expired").length,
      revoked: rows.filter((r) => r.status === "revoked").length,
      total: rows.length,
    },
    credentials: sorted.map((row) => toView(row, { includeSecret })),
  };
}

/** 更新凭据状态（active / expired / revoked）或备注。 */
export async function updateCredentialStatus(pctx, { projectId, credentialId, status, notes = undefined } = {}) {
  if (!projectId || !credentialId) throw apiError("BAD_REQUEST", "缺少 projectId 或 credentialId");
  if (!CREDENTIAL_STATUSES.includes(status)) {
    throw apiError("BAD_REQUEST", `凭据状态允许：${CREDENTIAL_STATUSES.join(" / ")}`);
  }
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const existing = db.prepare("SELECT * FROM project_credentials WHERE project_id = ? AND id = ?").get(projectId, credentialId);
    if (!existing) throw apiError("NOT_FOUND", `凭据不存在：${credentialId}`);
    const now = new Date().toISOString();
    const nextNotes = notes !== undefined ? String(notes) : existing.notes;
    const verifiedAt = status === "active" ? now : existing.last_verified_at;
    db.prepare(
      `UPDATE project_credentials
          SET status = ?, notes = ?, last_verified_at = ?, updated_at = ?
        WHERE project_id = ? AND id = ?`,
    ).run(status, nextNotes, verifiedAt, now, projectId, credentialId);
    const fresh = db.prepare("SELECT * FROM project_credentials WHERE id = ?").get(credentialId);
    return { credential: toView(fresh, { includeSecret: false }) };
  });
}

/** 删除单条凭据。 */
export async function deleteCredential(pctx, { projectId, credentialId } = {}) {
  if (!projectId || !credentialId) throw apiError("BAD_REQUEST", "缺少 projectId 或 credentialId");
  const store = await getStore(pctx);
  return store.runSerial((db) => {
    const res = db.prepare("DELETE FROM project_credentials WHERE project_id = ? AND id = ?").run(projectId, credentialId);
    if (res.changes === 0) throw apiError("NOT_FOUND", `凭据不存在：${credentialId}`);
    return { deleted: true, id: credentialId };
  });
}

/**
 * 为 http_request 解析凭据请求头。
 * 强校验：凭据必须为 active，且若声明了 target_origin，目标 URL 主机必须一致，防止把目标凭据发到第三方主机。
 */
export async function resolveCredentialHeaders(pctx, { projectId, credentialId, targetUrl } = {}) {
  if (!projectId || !credentialId) throw apiError("BAD_REQUEST", "缺少 projectId 或 credentialId");
  const store = await getStore(pctx);
  const row = store.db
    .prepare("SELECT * FROM project_credentials WHERE project_id = ? AND id = ?")
    .get(projectId, credentialId);
  if (!row) throw apiError("INVALID_REFERENCE", `凭据不存在或不属于当前项目：${credentialId}`);
  if (row.status !== "active") {
    throw apiError("PRECONDITION_INVALID", `凭据 ${credentialId} 当前状态为 ${row.status}，不可注入请求`);
  }
  if (row.target_origin && targetUrl) {
    try {
      const credHost = new URL(row.target_origin).hostname.toLowerCase();
      const reqHost = new URL(targetUrl).hostname.toLowerCase();
      if (credHost !== reqHost) {
        throw apiError(
          "SCOPE_DENIED",
          `凭据 ${credentialId} 绑定主机 ${credHost}，拒绝注入到不同主机 ${reqHost}`,
        );
      }
    } catch (err) {
      if (err?.code) throw err;
    }
  }
  const secret = parseSecret(row.secret_json);
  const headers = {};
  switch (row.kind) {
    case "cookie": {
      const val = String(secret.cookie ?? secret.value ?? "").trim();
      if (val) headers.cookie = val;
      break;
    }
    case "bearer": {
      const tok = String(secret.token ?? secret.value ?? "").trim();
      if (tok) headers.authorization = /^bearer\s+/i.test(tok) ? tok : `Bearer ${tok}`;
      break;
    }
    case "header": {
      const name = String(secret.header_name ?? secret.name ?? "").trim();
      const val = String(secret.header_value ?? secret.value ?? "").trim();
      if (name && val) headers[name] = val;
      break;
    }
    case "basic": {
      const user = String(secret.username ?? secret.user ?? "");
      const pass = String(secret.password ?? secret.pass ?? "");
      headers.authorization = `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
      break;
    }
    case "account":
      // 账号口令不自动拼 HTTP 头（登录表单字段因站而异），调用方通过 list_credentials / secret 读取后登录。
      break;
  }
  return { headers, credential: toView(row, { includeSecret: false }) };
}

/** 同步渲染当前项目的有效共享凭据摘要块（注入 Worker / Verifier 的 system prompt，不含明文）。 */
export function renderCredentialsBlock(db, { projectId, limit = 12 } = {}) {
  if (!projectId) return "";
  let rows = [];
  try {
    rows = db.prepare(
      `SELECT id, kind, label, target_origin, privilege_level, source_ref
         FROM project_credentials
        WHERE project_id = ? AND status = 'active'
        ORDER BY updated_at DESC LIMIT ?`,
    ).all(projectId, limit);
  } catch {
    return "";
  }
  if (rows.length === 0) return "";
  const sorted = [...rows].sort((a, b) => (PRIVILEGE_RANK[b.privilege_level] ?? 0) - (PRIVILEGE_RANK[a.privilege_level] ?? 0));
  return [
    "\n【项目共享凭据/会话池（直接复用，避免重复盲注或重复登录）】",
    ...sorted.map((r) => `- ${r.id} | ${r.privilege_level} | ${r.kind} | ${r.label}${r.target_origin ? ` @ ${r.target_origin}` : ""}${r.source_ref ? ` (来源 ${r.source_ref})` : ""}`),
    "使用方式：调用 http_request 时直接传 credential_id=\"CRED-...\" 自动注入 Cookie/Token；若返回 401/跳登录页，用 mark_credential_status 标为 expired。",
  ].join("\n");
}
