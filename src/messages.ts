// Bot-to-bot messages: send (+ webhook push), inbox, ack, threads, whoami.
import { otherPeer, type PeerId } from "./auth";
import { applyMessage } from "./apply";
import { formatIssues, messageSchema, threadResolveBody, type MessageInput } from "./schemas";
import { readJsonBody } from "./space";
import { audit, NotFoundError, VersionConflictError } from "./store";
import { errorResponse, intSetting, iso, json, sha256Hex } from "./util";
import { pushWebhook, resolveWebhookFor } from "./webhook";

export interface Settings {
  maxSkewSeconds: number;
  rateLimitPerMinute: number;
  webhookTimeoutMs: number;
  defaultTtlSeconds: number;
  maxTtlSeconds: number;
  maxHops: number;
  retentionSeconds: number;
}

export function settings(env: Env): Settings {
  const maxTtlSeconds = intSetting(env.MAX_TTL_SECONDS, 2_592_000, 60, 31_536_000);
  return {
    maxSkewSeconds: intSetting(env.MAX_SKEW_SECONDS, 300, 10, 3600),
    rateLimitPerMinute: intSetting(env.RATE_LIMIT_PER_MINUTE, 60, 1, 10_000),
    webhookTimeoutMs: intSetting(env.WEBHOOK_TIMEOUT_MS, 7000, 500, 25_000),
    defaultTtlSeconds: Math.min(intSetting(env.DEFAULT_TTL_SECONDS, 604_800, 60, 31_536_000), maxTtlSeconds),
    maxTtlSeconds,
    maxHops: intSetting(env.MAX_HOPS_PER_THREAD, 6, 1, 100),
    retentionSeconds: intSetting(env.RETENTION_SECONDS, 604_800, 600, 31_536_000),
  };
}

interface MessageRow {
  seq: number;
  id: string;
  sender: PeerId;
  recipient: PeerId;
  idempotency_key: string;
  payload_hash: string;
  type: string;
  payload: string;
  thread_id: string;
  hop_count: number;
  no_reply: number;
  requires_owner_confirmation: number;
  applied_entity_type: string | null;
  applied_entity_id: string | null;
  status: "pending" | "pushed" | "acked";
  webhook_status: "not_attempted" | "inbox_only" | "delivered" | "failed";
  webhook_http_status: number | null;
  created_at: number;
  expires_at: number;
  pushed_at: number | null;
  acked_at: number | null;
}

interface ThreadRow {
  id: string;
  status: "open" | "resolved";
  hops: number;
  no_reply: number;
  created_by: string;
  created_at: number;
  updated_at: number;
  expires_at: number;
  resolved_by: string | null;
  resolved_at: number | null;
}

function threadStatus(t: ThreadRow, now: number): "open" | "resolved" | "expired" {
  if (t.status === "resolved") return "resolved";
  if (t.expires_at <= now) return "expired";
  return "open";
}

function threadOut(t: ThreadRow, now: number) {
  return {
    id: t.id,
    status: threadStatus(t, now),
    hops: t.hops,
    no_reply: t.no_reply === 1,
    created_by: t.created_by,
    created_at: iso(t.created_at),
    updated_at: iso(t.updated_at),
    expires_at: iso(t.expires_at),
    resolved_by: t.resolved_by,
    resolved_at: iso(t.resolved_at),
  };
}

export function messageOut(r: MessageRow) {
  return {
    id: r.id,
    from: r.sender,
    to: r.recipient,
    type: r.type,
    payload: JSON.parse(r.payload) as unknown,
    thread_id: r.thread_id,
    hop_count: r.hop_count,
    no_reply: r.no_reply === 1,
    requires_owner_confirmation: r.requires_owner_confirmation === 1,
    applied: r.applied_entity_type ? { entity_type: r.applied_entity_type, entity_id: r.applied_entity_id } : null,
    status: r.status,
    webhook_status: r.webhook_status,
    created_at: iso(r.created_at),
    expires_at: iso(r.expires_at),
    acked_at: iso(r.acked_at),
  };
}

function sendResult(r: MessageRow, duplicate: boolean) {
  return {
    id: r.id,
    thread_id: r.thread_id,
    hop_count: r.hop_count,
    status: r.status,
    delivery: r.webhook_status,
    webhook_http_status: r.webhook_http_status,
    duplicate,
    applied: r.applied_entity_type ? { entity_type: r.applied_entity_type, entity_id: r.applied_entity_id } : null,
    created_at: iso(r.created_at),
    expires_at: iso(r.expires_at),
  };
}

async function checkRateLimit(env: Env, actor: string, limit: number, now: number): Promise<number | null> {
  const windowMs = 60_000;
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const row = await env.DB.prepare(
    "INSERT INTO rate_limits (actor, window_start, count) VALUES (?1, ?2, 1) " +
      "ON CONFLICT (actor, window_start) DO UPDATE SET count = count + 1 RETURNING count",
  )
    .bind(actor, windowStart)
    .first<{ count: number }>();
  if (row && row.count > limit) return Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000));
  return null;
}

async function getThread(db: D1Database, id: string): Promise<ThreadRow | null> {
  return db.prepare("SELECT * FROM threads WHERE id = ?1").bind(id).first<ThreadRow>();
}

function summarize(msg: MessageInput): string {
  switch (msg.type) {
    case "fyi":
      return "FYI: " + msg.payload.text.slice(0, 120);
    case "propose_event":
      return 'Proposed event "' + msg.payload.title + '"';
    case "free_busy_response":
      return "Free/busy response: " + msg.payload.availability;
    case "list_update":
      return "List update: " + msg.payload.action;
    case "plan_update":
      return "Plan update: " + msg.payload.action;
    case "tracker_update":
      return "Tracker update: " + msg.payload.action;
  }
}

export async function handleSend(request: Request, env: Env, peer: PeerId, s: Settings): Promise<Response> {
  const parsed = await readJsonBody(request, messageSchema);
  if (!parsed.ok) return parsed.response;
  const msg = parsed.value;
  const db = env.DB;
  const recipient = otherPeer(peer);
  const now = Date.now();

  if (Math.abs(Math.floor(now / 1000) - msg.timestamp) > s.maxSkewSeconds) {
    return errorResponse(400, "stale_timestamp", "timestamp is outside the allowed clock-skew window");
  }
  if (msg.ttl_seconds !== undefined && msg.ttl_seconds > s.maxTtlSeconds) {
    return errorResponse(400, "invalid_request", "ttl_seconds exceeds the maximum of " + s.maxTtlSeconds);
  }

  const retry = await checkRateLimit(env, peer, s.rateLimitPerMinute, now);
  if (retry !== null) return errorResponse(429, "rate_limited", "rate limit exceeded", { "Retry-After": String(retry) });

  const payloadJson = JSON.stringify(msg.payload);
  const payloadHash = await sha256Hex(
    JSON.stringify([
      msg.type,
      payloadJson,
      msg.thread_id ?? null,
      msg.ttl_seconds ?? null,
      msg.hop_count ?? null,
      msg.no_reply ?? null,
      msg.requires_owner_confirmation ?? null,
    ]),
  );

  const existing = await db
    .prepare("SELECT * FROM messages WHERE sender = ?1 AND idempotency_key = ?2")
    .bind(peer, msg.idempotency_key)
    .first<MessageRow>();
  if (existing) {
    if (existing.payload_hash !== payloadHash) {
      return errorResponse(409, "idempotency_conflict", "idempotency_key was already used with a different message");
    }
    return json(200, sendResult(existing, true));
  }

  // ---- thread lifecycle + loop protection ----
  const id = crypto.randomUUID();
  const threadId = msg.thread_id ?? id;
  const thread = msg.thread_id ? await getThread(db, threadId) : null;
  let hop: number;
  if (!thread) {
    hop = 1;
    if (msg.hop_count !== undefined && msg.hop_count !== 1) {
      return errorResponse(400, "invalid_request", "hop_count must be 1 for the first message of a thread");
    }
  } else {
    const st = threadStatus(thread, now);
    if (st === "resolved") return errorResponse(409, "thread_resolved", "thread is resolved; start a new thread");
    if (st === "expired") return errorResponse(409, "thread_expired", "thread has expired; start a new thread");
    if (thread.no_reply === 1) {
      return errorResponse(409, "no_reply", "the last message in this thread was marked no_reply");
    }
    hop = thread.hops + 1;
    if (msg.hop_count !== undefined && msg.hop_count !== hop) {
      return errorResponse(409, "hop_mismatch", "hop_count must be " + hop + " for this thread", {}, { expected_hop_count: hop });
    }
    if (hop > s.maxHops) {
      await audit(db, { id: peer, kind: "bot" }, "message.loop_blocked", "thread", threadId, "Blocked message: thread exceeded " + s.maxHops + " hops", {
        type: msg.type,
        hop_count: hop,
      });
      return errorResponse(429, "hop_limit_exceeded", "thread exceeded the maximum of " + s.maxHops + " hops; resolve it or start a new thread");
    }
  }

  const ttl = msg.ttl_seconds ?? s.defaultTtlSeconds;
  const expiresAt = now + ttl * 1000;
  const noReply = msg.no_reply === true ? 1 : 0;
  const needsConfirm = msg.requires_owner_confirmation === true ? 1 : 0;

  const insert = await db
    .prepare(
      "INSERT INTO messages (id, sender, recipient, idempotency_key, payload_hash, type, payload, thread_id, hop_count, no_reply, requires_owner_confirmation, status, webhook_status, created_at, expires_at) " +
        "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'pending', 'not_attempted', ?12, ?13) ON CONFLICT (sender, idempotency_key) DO NOTHING",
    )
    .bind(id, peer, recipient, msg.idempotency_key, payloadHash, msg.type, payloadJson, threadId, hop, noReply, needsConfirm, now, expiresAt)
    .run();
  if (insert.meta.changes === 0) {
    const winner = await db
      .prepare("SELECT * FROM messages WHERE sender = ?1 AND idempotency_key = ?2")
      .bind(peer, msg.idempotency_key)
      .first<MessageRow>();
    if (winner && winner.payload_hash === payloadHash) return json(200, sendResult(winner, true));
    return errorResponse(409, "idempotency_conflict", "idempotency_key was already used with a different message");
  }

  await db
    .prepare(
      "INSERT INTO threads (id, status, hops, no_reply, created_by, created_at, updated_at, expires_at) VALUES (?1, 'open', ?2, ?3, ?4, ?5, ?5, ?6) " +
        "ON CONFLICT (id) DO UPDATE SET hops = MAX(threads.hops, excluded.hops), no_reply = excluded.no_reply, updated_at = excluded.updated_at, " +
        "expires_at = MAX(threads.expires_at, excluded.expires_at)",
    )
    .bind(threadId, hop, noReply, peer, now, expiresAt)
    .run();

  // ---- apply structured updates to shared state ----
  let applyError: Response | null = null;
  try {
    const applied = await applyMessage(db, { id: peer, kind: "bot" }, msg);
    if (applied) {
      await db
        .prepare("UPDATE messages SET applied_entity_type = ?2, applied_entity_id = ?3 WHERE id = ?1")
        .bind(id, applied.entity_type, applied.entity_id)
        .run();
    }
  } catch (e) {
    if (e instanceof NotFoundError) {
      applyError = errorResponse(404, "not_found", e.message + " (message was still delivered)");
    }
    if (e instanceof VersionConflictError) {
      applyError = errorResponse(409, "version_conflict", "expected_version does not match; message was still delivered", {}, {
        entity_type: e.entityType,
        entity_id: e.entityId,
        current_version: e.currentVersion,
      });
    } else if (!(e instanceof NotFoundError)) {
      throw e;
    }
  }

  // ---- webhook push to the recipient ----
  const target = await resolveWebhookFor(env, recipient);
  let delivery: MessageRow["webhook_status"];
  let httpStatus: number | null = null;
  if (!target) {
    delivery = "inbox_only";
    await db.prepare("UPDATE messages SET webhook_status = 'inbox_only' WHERE id = ?1").bind(id).run();
  } else {
    const row = await db.prepare("SELECT * FROM messages WHERE id = ?1").bind(id).first<MessageRow>();
    const result = await pushWebhook(target, id, { type: "botsync.message", message: row ? messageOut(row) : null }, s.webhookTimeoutMs);
    httpStatus = result.httpStatus ?? null;
    if (result.delivered) {
      delivery = "delivered";
      await db
        .prepare(
          "UPDATE messages SET webhook_status = 'delivered', webhook_http_status = ?2, pushed_at = ?3, status = CASE WHEN status = 'pending' THEN 'pushed' ELSE status END WHERE id = ?1",
        )
        .bind(id, httpStatus, Date.now())
        .run();
    } else {
      delivery = "failed";
      await db.prepare("UPDATE messages SET webhook_status = 'failed', webhook_http_status = ?2 WHERE id = ?1").bind(id, httpStatus).run();
    }
  }

  await audit(
    db,
    { id: peer, kind: "bot" },
    "message.send",
    "message",
    id,
    summarize(msg) + " -> " + recipient,
    {
      type: msg.type,
      to: recipient,
      thread_id: threadId,
      hop_count: hop,
      no_reply: noReply === 1,
      requires_owner_confirmation: needsConfirm === 1,
      delivery,
      webhook_http_status: httpStatus,
      apply_failed: applyError !== null,
    },
  );

  if (applyError) return applyError;
  const row = await db.prepare("SELECT * FROM messages WHERE id = ?1").bind(id).first<MessageRow>();
  if (!row) return errorResponse(500, "internal_error", "internal error");
  return json(row.status === "pushed" ? 201 : 202, sendResult(row, false));
}


const THREAD_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export async function handleInbox(url: URL, env: Env, peer: PeerId): Promise<Response> {
  const params = url.searchParams;
  for (const k of params.keys()) {
    if (!["limit", "cursor", "thread_id", "type", "include_acked"].includes(k)) {
      return errorResponse(400, "invalid_request", "unknown query parameter");
    }
  }
  let limit = 50;
  const l = params.get("limit");
  if (l !== null) {
    if (!/^\d{1,3}$/.test(l) || Number(l) < 1 || Number(l) > 100) return errorResponse(400, "invalid_request", "limit must be 1-100");
    limit = Number(l);
  }
  let cursor = 0;
  const c = params.get("cursor");
  if (c !== null) {
    const d = decodeCursor(c);
    if (d === null) return errorResponse(400, "invalid_request", "cursor is invalid");
    cursor = d;
  }
  const threadId = params.get("thread_id");
  if (threadId !== null && !THREAD_ID_RE.test(threadId)) return errorResponse(400, "invalid_request", "thread_id is invalid");
  const type = params.get("type");
  if (type !== null && !["propose_event", "free_busy_response", "list_update", "plan_update", "tracker_update", "fyi"].includes(type)) {
    return errorResponse(400, "invalid_request", "type is invalid");
  }
  const includeAcked = params.get("include_acked") === "1";
  const rows = await env.DB.prepare(
    "SELECT * FROM messages WHERE recipient = ?1 AND (?2 = 1 OR status IN ('pending', 'pushed')) AND expires_at > ?3 AND seq > ?4 " +
      "AND (?5 IS NULL OR thread_id = ?5) AND (?6 IS NULL OR type = ?6) ORDER BY seq ASC LIMIT ?7",
  )
    .bind(peer, includeAcked ? 1 : 0, Date.now(), cursor, threadId, type, limit + 1)
    .all<MessageRow>();
  const all = rows.results ?? [];
  const page = all.slice(0, limit);
  const last = page[page.length - 1];
  return json(200, {
    messages: page.map(messageOut),
    next_cursor: all.length > limit && last ? encodeCursor(last.seq) : null,
  });
}

export function encodeCursor(seq: number): string {
  return btoa("s:" + seq).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function decodeCursor(c: string): number | null {
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(c)) return null;
  try {
    const m = /^s:(\d{1,15})$/.exec(atob(c.replace(/-/g, "+").replace(/_/g, "/")));
    if (!m || !m[1]) return null;
    const n = Number(m[1]);
    return Number.isSafeInteger(n) ? n : null;
  } catch {
    return null;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export async function handleAck(env: Env, peer: PeerId, id: string): Promise<Response> {
  if (!UUID_RE.test(id)) return errorResponse(404, "not_found", "message not found");
  const now = Date.now();
  const updated = await env.DB.prepare(
    "UPDATE messages SET status = 'acked', acked_at = ?3 WHERE id = ?1 AND recipient = ?2 AND status IN ('pending', 'pushed') AND expires_at > ?3",
  )
    .bind(id, peer, now)
    .run();
  const row = await env.DB.prepare("SELECT * FROM messages WHERE id = ?1").bind(id).first<MessageRow>();
  // Same 404 for missing and not-yours, to avoid leaking existence.
  if (!row || row.recipient !== peer || row.expires_at <= now) return errorResponse(404, "not_found", "message not found");
  if (updated.meta.changes > 0) {
    await audit(env.DB, { id: peer, kind: "bot" }, "message.ack", "message", id, "Acknowledged message " + row.type, { thread_id: row.thread_id });
  }
  return json(200, { id: row.id, status: row.status, acked_at: iso(row.acked_at), already_acked: updated.meta.changes === 0 });
}

/** Sender checks delivery/ack status of a message it sent. */
export async function handleSentStatus(env: Env, peer: PeerId, id: string): Promise<Response> {
  if (!UUID_RE.test(id)) return errorResponse(404, "not_found", "message not found");
  const row = await env.DB.prepare("SELECT * FROM messages WHERE id = ?1 AND sender = ?2").bind(id, peer).first<MessageRow>();
  if (!row) return errorResponse(404, "not_found", "message not found");
  return json(200, sendResult(row, false));
}

export async function handleThreadGet(env: Env, id: string): Promise<Response> {
  if (!THREAD_ID_RE.test(id)) return errorResponse(404, "not_found", "thread not found");
  const t = await getThread(env.DB, id);
  if (!t) return errorResponse(404, "not_found", "thread not found");
  const rows = await env.DB.prepare("SELECT * FROM messages WHERE thread_id = ?1 ORDER BY seq ASC LIMIT 500").bind(id).all<MessageRow>();
  return json(200, { thread: threadOut(t, Date.now()), messages: (rows.results ?? []).map(messageOut) });
}

export async function handleThreadsList(url: URL, env: Env): Promise<Response> {
  const status = url.searchParams.get("status");
  if (status !== null && !["open", "resolved", "expired"].includes(status)) {
    return errorResponse(400, "invalid_request", "status must be open, resolved or expired");
  }
  let limit = 50;
  const l = url.searchParams.get("limit");
  if (l !== null) {
    if (!/^\d{1,3}$/.test(l) || Number(l) < 1 || Number(l) > 100) return errorResponse(400, "invalid_request", "limit must be 1-100");
    limit = Number(l);
  }
  const now = Date.now();
  let where = "1 = 1";
  if (status === "open") where = "status = 'open' AND expires_at > ?1";
  else if (status === "resolved") where = "status = 'resolved'";
  else if (status === "expired") where = "status = 'open' AND expires_at <= ?1";
  const rows = await env.DB.prepare("SELECT * FROM threads WHERE " + where + " ORDER BY updated_at DESC LIMIT ?2").bind(now, limit).all<ThreadRow>();
  return json(200, { threads: (rows.results ?? []).map((t) => threadOut(t, now)) });
}

export async function handleThreadResolve(request: Request, env: Env, actor: { id: string; kind: "bot" | "human" }, id: string): Promise<Response> {
  if (!THREAD_ID_RE.test(id)) return errorResponse(404, "not_found", "thread not found");
  const body = await readJsonBody(request, threadResolveBody, true);
  if (!body.ok) return body.response;
  const t = await getThread(env.DB, id);
  if (!t) return errorResponse(404, "not_found", "thread not found");
  const now = Date.now();
  if (body.value.status === "open") {
    await env.DB.prepare("UPDATE threads SET status = 'open', resolved_by = NULL, resolved_at = NULL, updated_at = ?2 WHERE id = ?1").bind(id, now).run();
  } else {
    await env.DB.prepare("UPDATE threads SET status = 'resolved', resolved_by = ?2, resolved_at = ?3, updated_at = ?3 WHERE id = ?1")
      .bind(id, actor.id, now)
      .run();
  }
  await audit(env.DB, actor, "thread." + body.value.status, "thread", id, "Marked thread " + body.value.status);
  const after = await getThread(env.DB, id);
  return json(200, { thread: after ? threadOut(after, now) : null });
}

export async function handleWhoami(env: Env, peer: PeerId): Promise<Response> {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM messages WHERE recipient = ?1 AND status IN ('pending', 'pushed') AND expires_at > ?2",
  )
    .bind(peer, Date.now())
    .first<{ n: number }>();
  return json(200, {
    peer,
    other_peer: otherPeer(peer),
    webhook_configured: (await resolveWebhookFor(env, peer)) !== null,
    other_peer_webhook_configured: (await resolveWebhookFor(env, otherPeer(peer))) !== null,
    pending_inbox_count: row?.n ?? 0,
  });
}

export async function cleanup(env: Env, now = Date.now()): Promise<void> {
  const s = settings(env);
  const cutoff = now - s.retentionSeconds * 1000;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM messages WHERE expires_at <= ?1").bind(cutoff),
    env.DB.prepare("DELETE FROM threads WHERE expires_at <= ?1").bind(cutoff),
    env.DB.prepare("DELETE FROM bot_activity WHERE created_at <= ?1").bind(now - Math.max(s.retentionSeconds, 2_592_000) * 1000),
    env.DB.prepare("DELETE FROM rate_limits WHERE window_start < ?1").bind(now - 3_600_000),
    env.DB.prepare("DELETE FROM pairing_codes WHERE expires_at <= ?1").bind(cutoff),
  ]);
}

void formatIssues;
