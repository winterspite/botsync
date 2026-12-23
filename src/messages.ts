// Bot-to-bot messages: N-member send (+ parallel webhook fan-out), per-member inbox, ack, threads, whoami.
import { isLegacyPeer, listActiveMembers, otherPeer, type AuthenticatedMember } from "./auth";
import { applyMessage } from "./apply";
import { SpaceAccessError } from "./spaces";
import { MESSAGE_TYPES, messageSchema, threadResolveBody, type MessageInput } from "./schemas";
import { requiredScopeForMessageType, requireScope } from "./scopes";
import { readJsonBody } from "./space";
import { actionDecisionsForMessages } from "./approvals";
import { listRequests } from "./coordination";
import { assertOwner, visibleSpaces } from "./household";
import { audit, InvalidInputError, NotFoundError, VersionConflictError } from "./store";
import { errorResponse, intSetting, iso, json, parseLimit, sha256Hex, UUID_RE } from "./util";
import { pushWebhook, resolveWebhookFor } from "./webhook";

export interface Settings {
  maxSkewSeconds: number;
  rateLimitPerMinute: number;
  webhookTimeoutMs: number;
  defaultTtlSeconds: number;
  maxTtlSeconds: number;
  maxHops: number;
  maxRepliesPerMemberPerThread: number;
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
    maxRepliesPerMemberPerThread: intSetting(env.MAX_REPLIES_PER_MEMBER_PER_THREAD, 3, 1, 50),
    retentionSeconds: intSetting(env.RETENTION_SECONDS, 604_800, 600, 31_536_000),
  };
}

interface MessageRow {
  seq: number;
  id: string;
  sender: string;
  recipient: string;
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
  deliver_at: number | null;
  dispatched_at: number | null;
}

/** How far ahead a message can be scheduled. */
const MAX_SCHEDULE_AHEAD_MS = 366 * 86_400_000;
/**
 * Types that can be scheduled: notes, questions, and proposals. Types that change shared state are excluded,
 * because their permission and version checks have to happen when the change is made.
 */
const SCHEDULABLE_TYPES: ReadonlySet<string> = new Set(["fyi", "query_request", "action_proposal"]);
/** SQL condition for "recipients can see this message" (alias m, now bound at the given parameter). */
const deliveredBy = (param: string) => "(m.deliver_at IS NULL OR m.deliver_at <= " + param + ")";

interface DeliveryRow {
  message_id: string;
  recipient_id: string;
  status: "pending" | "pushed" | "acked";
  delivery: "not_attempted" | "inbox_only" | "delivered" | "failed" | null;
  webhook_status: number | null;
  pushed_at: number | null;
  acked_at: number | null;
}

interface InboxRow extends MessageRow {
  d_recipient_id: string;
  d_status: "pending" | "pushed" | "acked";
  d_delivery: "not_attempted" | "inbox_only" | "delivered" | "failed" | null;
  d_acked_at: number | null;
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
    deliver_at: iso(r.deliver_at),
  };
}

function inboxMessageOut(r: InboxRow) {
  return {
    id: r.id,
    from: r.sender,
    to: r.recipient,
    recipient_id: r.d_recipient_id,
    type: r.type,
    payload: JSON.parse(r.payload) as unknown,
    thread_id: r.thread_id,
    hop_count: r.hop_count,
    no_reply: r.no_reply === 1,
    requires_owner_confirmation: r.requires_owner_confirmation === 1,
    applied: r.applied_entity_type ? { entity_type: r.applied_entity_type, entity_id: r.applied_entity_id } : null,
    status: r.d_status,
    webhook_status: r.d_delivery ?? r.webhook_status,
    created_at: iso(r.created_at),
    expires_at: iso(r.expires_at),
    acked_at: iso(r.d_acked_at),
    deliver_at: iso(r.deliver_at),
  };
}

/** True until a scheduled message is pushed or becomes visible in the recipient's inbox. */
const isScheduled = (r: MessageRow, now = Date.now()) => r.deliver_at !== null && r.dispatched_at === null && r.deliver_at > now;

function sendResult(r: MessageRow, deliveries: DeliveryRow[], duplicate: boolean) {
  return {
    id: r.id,
    to: r.recipient,
    recipients: deliveries.map((d) => d.recipient_id),
    thread_id: r.thread_id,
    hop_count: r.hop_count,
    no_reply: r.no_reply === 1,
    status: r.status,
    delivery: r.webhook_status,
    webhook_http_status: r.webhook_http_status,
    deliveries: deliveries.map((d) => ({
      recipient_id: d.recipient_id,
      status: d.status,
      delivery: d.delivery ?? "not_attempted",
      webhook_http_status: d.webhook_status,
      acked_at: iso(d.acked_at),
    })),
    duplicate,
    deliver_at: iso(r.deliver_at),
    scheduled: isScheduled(r),
    applied: r.applied_entity_type ? { entity_type: r.applied_entity_type, entity_id: r.applied_entity_id } : null,
    created_at: iso(r.created_at),
    expires_at: iso(r.expires_at),
  };
}

async function getDeliveries(db: D1Database, messageId: string): Promise<DeliveryRow[]> {
  const rows = await db
    .prepare("SELECT * FROM message_deliveries WHERE message_id = ?1 ORDER BY recipient_id ASC")
    .bind(messageId)
    .all<DeliveryRow>();
  return rows.results ?? [];
}

export async function checkRateLimit(env: Env, actor: string, limit: number, now: number): Promise<number | null> {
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
    case "query_request":
      return "Query (read-only): " + (msg.payload.summary ?? msg.payload.subject ?? msg.payload.text ?? "").slice(0, 120);
    case "query_response":
      return "Query response: " + msg.payload.status + (msg.payload.answer ? " - " + msg.payload.answer.slice(0, 120) : "");
    case "action_proposal":
      return "Needs owner confirmation: " + (msg.payload.summary ?? msg.payload.action ?? msg.payload.text ?? "").slice(0, 120);
    case "action_result":
      return "Action result: " + msg.payload.status + (msg.payload.summary ? " - " + msg.payload.summary.slice(0, 120) : "");
  }
}

/** Pushes a stored message to every recipient's webhook in parallel and records per-recipient and overall delivery. */
async function fanOut(env: Env, id: string, recipients: string[], s: Settings) {
  const db = env.DB;
  const currentRow = await db.prepare("SELECT * FROM messages WHERE id = ?1").bind(id).first<MessageRow>();
  const basePayload = currentRow ? messageOut(currentRow) : null;

  const fanoutResults = await Promise.allSettled(
    recipients.map(async (rId) => {
      const target = await resolveWebhookFor(env, rId);
      if (!target) {
        await db
          .prepare("UPDATE message_deliveries SET delivery = 'inbox_only' WHERE message_id = ?1 AND recipient_id = ?2")
          .bind(id, rId)
          .run();
        return { recipientId: rId, delivery: "inbox_only" as const, httpStatus: null as number | null };
      }
      const pushBody = {
        type: "botsync.message",
        message: basePayload ? { ...basePayload, recipient_id: rId } : null,
      };
      const result = await pushWebhook(target, id, pushBody, s.webhookTimeoutMs);
      const httpStatus = result.httpStatus ?? null;
      if (result.delivered) {
        await db
          .prepare(
            "UPDATE message_deliveries SET delivery = 'delivered', webhook_status = ?3, pushed_at = ?4, status = CASE WHEN status = 'pending' THEN 'pushed' ELSE status END WHERE message_id = ?1 AND recipient_id = ?2",
          )
          .bind(id, rId, httpStatus, Date.now())
          .run();
        return { recipientId: rId, delivery: "delivered" as const, httpStatus };
      }
      await db
        .prepare("UPDATE message_deliveries SET delivery = 'failed', webhook_status = ?3 WHERE message_id = ?1 AND recipient_id = ?2")
        .bind(id, rId, httpStatus)
        .run();
      return { recipientId: rId, delivery: "failed" as const, httpStatus };
    }),
  );

  let anyDelivered = false;
  let anyFailed = false;
  let singleHttpStatus: number | null = null;
  for (const r of fanoutResults) {
    if (r.status === "fulfilled") {
      if (r.value.delivery === "delivered") anyDelivered = true;
      else if (r.value.delivery === "failed") anyFailed = true;
      if (recipients.length === 1) singleHttpStatus = r.value.httpStatus;
    } else {
      anyFailed = true;
    }
  }

  let aggDelivery: MessageRow["webhook_status"];
  if (anyDelivered) {
    aggDelivery = "delivered";
    await db
      .prepare(
        "UPDATE messages SET webhook_status = 'delivered', webhook_http_status = ?2, pushed_at = ?3, status = CASE WHEN status = 'pending' THEN 'pushed' ELSE status END WHERE id = ?1",
      )
      .bind(id, singleHttpStatus, Date.now())
      .run();
  } else if (anyFailed) {
    aggDelivery = "failed";
    await db.prepare("UPDATE messages SET webhook_status = 'failed', webhook_http_status = ?2 WHERE id = ?1").bind(id, singleHttpStatus).run();
  } else {
    aggDelivery = "inbox_only";
    await db.prepare("UPDATE messages SET webhook_status = 'inbox_only' WHERE id = ?1").bind(id).run();
  }
  return { aggDelivery, singleHttpStatus };
}

const DISPATCH_BATCH = 25;

/**
 * Pushes scheduled messages that are due. Runs from the cron trigger and after inbox polls. Each message is claimed
 * with a conditional update first, so overlapping runs never push it twice. The inbox shows due messages either way.
 */
export async function dispatchDue(env: Env, now = Date.now()): Promise<number> {
  const db = env.DB;
  const s = settings(env);
  const due = await db
    .prepare(
      "SELECT id, sender, thread_id FROM messages WHERE deliver_at IS NOT NULL AND dispatched_at IS NULL AND deliver_at <= ?1 AND expires_at > ?1 ORDER BY deliver_at ASC LIMIT ?2",
    )
    .bind(now, DISPATCH_BATCH)
    .all<{ id: string; sender: string; thread_id: string }>();
  let sent = 0;
  for (const m of due.results ?? []) {
    // Moving seq to the end keeps the message ahead of any inbox cursor a recipient saved while it was hidden.
    const claim = await db
      .prepare("UPDATE messages SET dispatched_at = ?2, seq = (SELECT MAX(seq) + 1 FROM messages) WHERE id = ?1 AND dispatched_at IS NULL")
      .bind(m.id, now)
      .run();
    if (claim.meta.changes === 0) continue;
    // Someone may have already read and acknowledged it from their inbox.
    const recipients = (await getDeliveries(db, m.id)).filter((d) => d.status !== "acked").map((d) => d.recipient_id);
    if (recipients.length > 0) await fanOut(env, m.id, recipients, s);
    await audit(db, { id: m.sender, kind: "bot" }, "message.deliver", "message", m.id, "Delivered a scheduled message", { thread_id: m.thread_id, recipients });
    sent += 1;
  }
  return sent;
}

/** GET /api/bot/messages/scheduled: the caller's own messages that have not been delivered yet. */
export async function handleScheduledList(env: Env, member: AuthenticatedMember): Promise<Response> {
  const rows = await env.DB
    .prepare("SELECT * FROM messages WHERE sender = ?1 AND deliver_at > ?2 AND dispatched_at IS NULL ORDER BY deliver_at ASC LIMIT 100")
    .bind(member.id, Date.now())
    .all<MessageRow>();
  return json(200, { messages: (rows.results ?? []).map(messageOut) });
}

/** DELETE /api/bot/messages/:id: the sender cancels a scheduled message before it is delivered. */
export async function handleScheduledCancel(env: Env, member: AuthenticatedMember, id: string): Promise<Response> {
  const db = env.DB;
  const row = UUID_RE.test(id) ? await db.prepare("SELECT * FROM messages WHERE id = ?1 AND sender = ?2").bind(id, member.id).first<MessageRow>() : null;
  if (!row) return errorResponse(404, "not_found", "message not found");
  const removed = await db
    .prepare("DELETE FROM messages WHERE id = ?1 AND deliver_at > ?2 AND dispatched_at IS NULL")
    .bind(id, Date.now())
    .run();
  if (removed.meta.changes === 0) return errorResponse(409, "already_delivered", "only a scheduled message that has not been delivered can be cancelled");
  await db.batch([
    db.prepare("DELETE FROM message_deliveries WHERE message_id = ?1").bind(id),
    db.prepare("DELETE FROM threads WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM messages WHERE thread_id = ?1)").bind(row.thread_id),
  ]);
  await audit(db, { id: member.id, kind: "bot" }, "message.cancel", "message", id, "Cancelled a scheduled message");
  return json(200, { cancelled: true, id });
}

export async function handleSend(request: Request, env: Env, member: AuthenticatedMember, s: Settings): Promise<Response> {
  const parsed = await readJsonBody(request, messageSchema);
  if (!parsed.ok) return parsed.response;
  const msg = parsed.value;
  const db = env.DB;
  const sender = member.id;
  const now = Date.now();

  if (Math.abs(Math.floor(now / 1000) - msg.timestamp) > s.maxSkewSeconds) {
    return errorResponse(400, "stale_timestamp", "timestamp is outside the allowed clock-skew window");
  }
  if (msg.ttl_seconds !== undefined && msg.ttl_seconds > s.maxTtlSeconds) {
    return errorResponse(400, "invalid_request", "ttl_seconds exceeds the maximum of " + s.maxTtlSeconds);
  }

  // A deliver_at that is already due means "now".
  const requestedAt = msg.deliver_at === undefined ? null : Date.parse(msg.deliver_at);
  const deliverAt = requestedAt !== null && requestedAt > now ? requestedAt : null;
  if (deliverAt !== null) {
    if (!SCHEDULABLE_TYPES.has(msg.type)) {
      return errorResponse(400, "invalid_request", "deliver_at is only supported for " + [...SCHEDULABLE_TYPES].join(", "));
    }
    if (deliverAt - now > MAX_SCHEDULE_AHEAD_MS) return errorResponse(400, "invalid_request", "deliver_at can be at most one year ahead");
    if (msg.thread_id !== undefined) return errorResponse(400, "invalid_request", "a scheduled message always starts a new thread; omit thread_id");
  }

  // ---- resolve target recipients ----
  const activeMembers = await listActiveMembers(env);
  const otherActive = activeMembers.filter((m) => m.id !== sender);
  const otherIds = new Set(otherActive.map((m) => m.id));

  let recipients: string[];
  let isBroadcast: boolean;
  let recipientCol: string;

  if (msg.to === undefined) {
    if (otherActive.length === 0) {
      return errorResponse(400, "no_recipients", "no other active members are configured in this room");
    }
    const onlyOther = otherActive.length === 1 ? otherActive[0] : undefined;
    if (onlyOther) {
      recipients = [onlyOther.id];
      isBroadcast = false;
      recipientCol = onlyOther.id;
    } else {
      recipients = otherActive.map((m) => m.id);
      isBroadcast = true;
      recipientCol = "all";
    }
  } else if (msg.to === "all") {
    if (otherActive.length === 0) {
      return errorResponse(400, "no_recipients", "no other active members are configured in this room");
    }
    recipients = otherActive.map((m) => m.id);
    isBroadcast = true;
    recipientCol = "all";
  } else if (typeof msg.to === "string") {
    if (msg.to === sender) {
      return errorResponse(400, "invalid_recipient", "cannot send a message to yourself");
    }
    if (!otherIds.has(msg.to)) {
      return errorResponse(404, "recipient_not_found", "recipient member not found or inactive");
    }
    recipients = [msg.to];
    isBroadcast = false;
    recipientCol = msg.to;
  } else {
    const deduped = Array.from(new Set(msg.to)).filter((id) => id !== sender);
    if (deduped.length === 0) {
      return errorResponse(400, "invalid_recipient", "at least one recipient other than sender is required");
    }
    const missing = deduped.filter((id) => !otherIds.has(id));
    if (missing.length > 0) {
      return errorResponse(404, "recipient_not_found", "recipient member not found or inactive: " + missing.join(", "));
    }
    recipients = deduped;
    isBroadcast = recipients.length > 1;
    recipientCol = recipients.length === 1 && recipients[0] !== undefined ? recipients[0] : "all";
  }

  // ---- enforce messaging & structured side-effect scopes ----
  const sendScopeErr = requireScope(member.scopes, isBroadcast ? "messages:broadcast" : "messages:send");
  if (sendScopeErr) return sendScopeErr;
  const typeScope = requiredScopeForMessageType(msg.type);
  if (typeScope) {
    const typeScopeErr = requireScope(member.scopes, typeScope);
    if (typeScopeErr) return typeScopeErr;
  }
  // free_busy_response with planner_id + availability="free" mutates the planner to confirmed.
  if (msg.type === "free_busy_response" && msg.payload.planner_id !== undefined && msg.payload.availability === "free") {
    const plannerScopeErr = requireScope(member.scopes, "planners:write");
    if (plannerScopeErr) return plannerScopeErr;
  }

  if ((msg.type === "plan_update" || msg.type === "propose_event") && msg.payload.owner) {
    await assertOwner(env, "payload.owner", msg.payload.owner);
  }

  const retry = await checkRateLimit(env, sender, s.rateLimitPerMinute, now);
  if (retry !== null) return errorResponse(429, "rate_limited", "rate limit exceeded", { "Retry-After": String(retry) });

  const payloadJson = JSON.stringify(msg.payload);
  const payloadHash = await sha256Hex(
    JSON.stringify([
      msg.type,
      payloadJson,
      msg.to ?? null,
      msg.thread_id ?? null,
      msg.ttl_seconds ?? null,
      msg.hop_count ?? null,
      msg.no_reply ?? null,
      msg.requires_owner_confirmation ?? null,
      // Appended only when set, so retries of messages stored before deliver_at existed still match.
      ...(msg.deliver_at === undefined ? [] : [msg.deliver_at]),
    ]),
  );

  const existing = await db
    .prepare("SELECT * FROM messages WHERE sender = ?1 AND idempotency_key = ?2")
    .bind(sender, msg.idempotency_key)
    .first<MessageRow>();
  if (existing) {
    if (existing.payload_hash !== payloadHash) {
      return errorResponse(409, "idempotency_conflict", "idempotency_key was already used with a different message");
    }
    const existingDeliveries = await getDeliveries(db, existing.id);
    return json(200, sendResult(existing, existingDeliveries, true));
  }

  // ---- thread lifecycle + loop & broadcast-storm protection ----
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
    // Only existing participants may post into an existing thread (prevents thread hijacking & unauthorized resolve).
    if (!(await isThreadParticipant(db, threadId, sender))) {
      return errorResponse(404, "not_found", "thread not found");
    }
    const waiting = await db
      .prepare("SELECT 1 AS ok FROM messages WHERE thread_id = ?1 AND deliver_at > ?2 LIMIT 1")
      .bind(threadId, now)
      .first<{ ok: number }>();
    if (waiting) return errorResponse(409, "thread_scheduled", "this thread starts with a scheduled message that has not been delivered yet");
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
      await audit(db, { id: sender, kind: "bot" }, "message.loop_blocked", "thread", threadId, "Blocked message: thread exceeded " + s.maxHops + " hops", {
        type: msg.type,
        hop_count: hop,
      });
      return errorResponse(429, "hop_limit_exceeded", "thread exceeded the maximum of " + s.maxHops + " hops; resolve it or start a new thread");
    }
    const senderCountRow = await db
      .prepare("SELECT COUNT(*) AS n FROM messages WHERE thread_id = ?1 AND sender = ?2")
      .bind(threadId, sender)
      .first<{ n: number }>();
    const senderCount = senderCountRow?.n ?? 0;
    if (senderCount >= s.maxRepliesPerMemberPerThread) {
      await audit(
        db,
        { id: sender, kind: "bot" },
        "message.loop_blocked",
        "thread",
        threadId,
        "Blocked message: member exceeded " + s.maxRepliesPerMemberPerThread + " messages in thread",
        {
          type: msg.type,
          member_thread_count: senderCount,
          max_replies_per_member: s.maxRepliesPerMemberPerThread,
        },
      );
      return errorResponse(
        429,
        "member_thread_limit_exceeded",
        "member exceeded the maximum of " + s.maxRepliesPerMemberPerThread + " messages in this thread",
      );
    }
  }

  const ttl = msg.ttl_seconds ?? s.defaultTtlSeconds;
  const expiresAt = (deliverAt ?? now) + ttl * 1000;
  // Broadcasts default no_reply: true unless explicitly set no_reply: false to prevent N^2 reply storms.
  const noReply = msg.no_reply !== undefined ? (msg.no_reply ? 1 : 0) : isBroadcast ? 1 : 0;
  // Server-enforced safety invariant: every action_proposal requires the receiving bot's owner to confirm,
  // regardless of what the sender put in requires_owner_confirmation.
  const needsConfirm = msg.type === "action_proposal" || msg.requires_owner_confirmation === true ? 1 : 0;

  const insert = await db
    .prepare(
      "INSERT INTO messages (id, sender, recipient, idempotency_key, payload_hash, type, payload, thread_id, hop_count, no_reply, requires_owner_confirmation, status, webhook_status, created_at, expires_at, deliver_at) " +
        "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'pending', 'not_attempted', ?12, ?13, ?14) ON CONFLICT (sender, idempotency_key) DO NOTHING",
    )
    .bind(id, sender, recipientCol, msg.idempotency_key, payloadHash, msg.type, payloadJson, threadId, hop, noReply, needsConfirm, now, expiresAt, deliverAt)
    .run();
  if (insert.meta.changes === 0) {
    const winner = await db
      .prepare("SELECT * FROM messages WHERE sender = ?1 AND idempotency_key = ?2")
      .bind(sender, msg.idempotency_key)
      .first<MessageRow>();
    if (winner && winner.payload_hash === payloadHash) {
      const winnerDeliveries = await getDeliveries(db, winner.id);
      return json(200, sendResult(winner, winnerDeliveries, true));
    }
    return errorResponse(409, "idempotency_conflict", "idempotency_key was already used with a different message");
  }

  // Insert per-recipient delivery rows + update thread state in a batch.
  const batchStmts: D1PreparedStatement[] = recipients.map((rId) =>
    db
      .prepare(
        "INSERT INTO message_deliveries (message_id, recipient_id, status, delivery) VALUES (?1, ?2, 'pending', 'not_attempted')",
      )
      .bind(id, rId),
  );
  batchStmts.push(
    db
      .prepare(
        "INSERT INTO threads (id, status, hops, no_reply, created_by, created_at, updated_at, expires_at) VALUES (?1, 'open', ?2, ?3, ?4, ?5, ?5, ?6) " +
          "ON CONFLICT (id) DO UPDATE SET hops = MAX(threads.hops, excluded.hops), no_reply = excluded.no_reply, updated_at = excluded.updated_at, " +
          "expires_at = MAX(threads.expires_at, excluded.expires_at)",
      )
      .bind(threadId, hop, noReply, sender, now, expiresAt),
  );
  await db.batch(batchStmts);

  if (deliverAt !== null) {
    await audit(db, { id: sender, kind: "bot" }, "message.schedule", "message", id, "Scheduled a message for " + iso(deliverAt), {
      type: msg.type,
      to: recipientCol,
      recipients,
      thread_id: threadId,
    });
    const scheduled = await db.prepare("SELECT * FROM messages WHERE id = ?1").bind(id).first<MessageRow>();
    if (!scheduled) return errorResponse(500, "internal_error", "internal error");
    return json(202, sendResult(scheduled, await getDeliveries(db, id), false));
  }

  // ---- apply structured updates to shared state ----
  let applyError: Response | null = null;
  try {
    const applied = await applyMessage(db, { id: sender, kind: "bot", name: member.display_name }, msg, member);
    if (applied) {
      await db
        .prepare("UPDATE messages SET applied_entity_type = ?2, applied_entity_id = ?3 WHERE id = ?1")
        .bind(id, applied.entity_type, applied.entity_id)
        .run();
    }
  } catch (e) {
    if (e instanceof SpaceAccessError) {
      applyError = errorResponse(403, e.code, e.message + " (message was still delivered)", {}, e.extra);
    } else if (e instanceof InvalidInputError) {
      applyError = errorResponse(400, "invalid_request", e.message + " (message was still delivered)");
    } else if (e instanceof NotFoundError) {
      applyError = errorResponse(404, "not_found", e.message + " (message was still delivered)");
    } else if (e instanceof VersionConflictError) {
      applyError = errorResponse(409, "version_conflict", "expected_version does not match; message was still delivered", {}, {
        entity_type: e.entityType,
        entity_id: e.entityId,
        current_version: e.currentVersion,
      });
    } else {
      throw e;
    }
  }

  const { aggDelivery, singleHttpStatus } = await fanOut(env, id, recipients, s);

  await audit(
    db,
    { id: sender, kind: "bot" },
    "message.send",
    "message",
    id,
    summarize(msg) + " -> " + (isBroadcast ? recipientCol + " (" + recipients.length + ")" : recipients[0]),
    {
      type: msg.type,
      to: recipientCol,
      recipients,
      thread_id: threadId,
      hop_count: hop,
      no_reply: noReply === 1,
      requires_owner_confirmation: needsConfirm === 1,
      delivery: aggDelivery,
      webhook_http_status: singleHttpStatus,
      apply_failed: applyError !== null,
    },
  );

  if (applyError) return applyError;
  const [row, deliveries] = await Promise.all([
    db.prepare("SELECT * FROM messages WHERE id = ?1").bind(id).first<MessageRow>(),
    getDeliveries(db, id),
  ]);
  if (!row) return errorResponse(500, "internal_error", "internal error");
  return json(row.status === "pushed" ? 201 : 202, sendResult(row, deliveries, false));
}

const THREAD_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export async function handleInbox(url: URL, env: Env, member: AuthenticatedMember): Promise<Response> {
  const params = url.searchParams;
  for (const k of params.keys()) {
    if (!["limit", "cursor", "thread_id", "type", "include_acked"].includes(k)) {
      return errorResponse(400, "invalid_request", "unknown query parameter");
    }
  }
  const limit = parseLimit(params.get("limit"), 50, 100);
  if (limit === null) return errorResponse(400, "invalid_request", "limit must be 1-100");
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
  if (type !== null && !(MESSAGE_TYPES as readonly string[]).includes(type)) {
    return errorResponse(400, "invalid_request", "type is invalid");
  }
  const includeAcked = params.get("include_acked") === "1";
  const rows = await env.DB.prepare(
    "SELECT m.*, d.recipient_id AS d_recipient_id, d.status AS d_status, d.delivery AS d_delivery, d.acked_at AS d_acked_at " +
      "FROM messages m INNER JOIN message_deliveries d ON d.message_id = m.id " +
      "WHERE d.recipient_id = ?1 AND (?2 = 1 OR d.status IN ('pending', 'pushed')) AND m.expires_at > ?3 AND m.seq > ?4 AND " +
      deliveredBy("?3") +
      " " +
      "AND (?5 IS NULL OR m.thread_id = ?5) AND (?6 IS NULL OR m.type = ?6) ORDER BY m.seq ASC LIMIT ?7",
  )
    .bind(member.id, includeAcked ? 1 : 0, Date.now(), cursor, threadId, type, limit + 1)
    .all<InboxRow>();
  const all = rows.results ?? [];
  const page = all.slice(0, limit);
  const last = page[page.length - 1];
  return json(200, {
    messages: page.map(inboxMessageOut),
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

export async function handleAck(env: Env, member: AuthenticatedMember, id: string): Promise<Response> {
  if (!UUID_RE.test(id)) return errorResponse(404, "not_found", "message not found");
  const now = Date.now();
  const row = await env.DB.prepare(
    "SELECT m.id, m.type, m.thread_id, m.expires_at, d.status AS d_status, d.acked_at AS d_acked_at " +
      "FROM messages m INNER JOIN message_deliveries d ON d.message_id = m.id " +
      "WHERE m.id = ?1 AND d.recipient_id = ?2 AND " +
      deliveredBy("?3"),
  )
    .bind(id, member.id, now)
    .first<{
      id: string;
      type: string;
      thread_id: string;
      expires_at: number;
      d_status: "pending" | "pushed" | "acked";
      d_acked_at: number | null;
    }>();
  // Same 404 for missing and not-yours, to avoid leaking existence.
  if (!row || row.expires_at <= now) return errorResponse(404, "not_found", "message not found");

  const updated = await env.DB.prepare(
    "UPDATE message_deliveries SET status = 'acked', acked_at = ?3 WHERE message_id = ?1 AND recipient_id = ?2 AND status IN ('pending', 'pushed')",
  )
    .bind(id, member.id, now)
    .run();

  if (updated.meta.changes > 0) {
    // If all deliveries for this message are now acked, mark the parent message acked too.
    const remaining = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM message_deliveries WHERE message_id = ?1 AND status != 'acked'",
    )
      .bind(id)
      .first<{ n: number }>();
    if ((remaining?.n ?? 0) === 0) {
      await env.DB.prepare("UPDATE messages SET status = 'acked', acked_at = ?2 WHERE id = ?1").bind(id, now).run();
    }
    await audit(env.DB, { id: member.id, kind: "bot" }, "message.ack", "message", id, "Acknowledged message " + row.type, {
      thread_id: row.thread_id,
    });
  }

  const after = await env.DB.prepare(
    "SELECT status, acked_at FROM message_deliveries WHERE message_id = ?1 AND recipient_id = ?2",
  )
    .bind(id, member.id)
    .first<{ status: string; acked_at: number | null }>();

  return json(200, {
    id: row.id,
    status: after?.status ?? "acked",
    acked_at: iso(after?.acked_at ?? now),
    already_acked: updated.meta.changes === 0,
  });
}

/** Sender checks delivery/ack status of a message it sent. */
export async function handleSentStatus(env: Env, member: AuthenticatedMember, id: string): Promise<Response> {
  if (!UUID_RE.test(id)) return errorResponse(404, "not_found", "message not found");
  const row = await env.DB.prepare("SELECT * FROM messages WHERE id = ?1 AND sender = ?2").bind(id, member.id).first<MessageRow>();
  if (!row) return errorResponse(404, "not_found", "message not found");
  const deliveries = await getDeliveries(env.DB, id);
  return json(200, sendResult(row, deliveries, false));
}

async function isThreadParticipant(db: D1Database, threadId: string, memberId: string): Promise<boolean> {
  const row = await db
    .prepare(
      "SELECT 1 AS ok FROM messages m " +
        "LEFT JOIN message_deliveries d ON d.message_id = m.id AND d.recipient_id = ?2 " +
        "WHERE m.thread_id = ?1 AND (m.sender = ?2 OR (d.recipient_id IS NOT NULL AND " +
        deliveredBy("?3") +
        ")) LIMIT 1",
    )
    .bind(threadId, memberId, Date.now())
    .first<{ ok: number }>();
  return row !== null;
}

export async function handleThreadGet(env: Env, id: string, memberId?: string): Promise<Response> {
  if (!THREAD_ID_RE.test(id)) return errorResponse(404, "not_found", "thread not found");
  const t = await getThread(env.DB, id);
  if (!t) return errorResponse(404, "not_found", "thread not found");
  if (memberId !== undefined) {
    const rows = await env.DB.prepare(
      "SELECT DISTINCT m.* FROM messages m " +
        "LEFT JOIN message_deliveries d ON d.message_id = m.id AND d.recipient_id = ?2 " +
        "WHERE m.thread_id = ?1 AND (m.sender = ?2 OR (d.recipient_id IS NOT NULL AND " +
        deliveredBy("?3") +
        ")) ORDER BY m.seq ASC LIMIT 500",
    )
      .bind(id, memberId, Date.now())
      .all<MessageRow>();
    const visible = rows.results ?? [];
    if (visible.length === 0) return errorResponse(404, "not_found", "thread not found");
    return json(200, { thread: threadOut(t, Date.now()), messages: visible.map(messageOut) });
  }
  const [rows, parts] = await Promise.all([
    env.DB.prepare("SELECT * FROM messages WHERE thread_id = ?1 ORDER BY seq ASC LIMIT 500").bind(id).all<MessageRow>(),
    env.DB
      .prepare(
        "SELECT sender AS id FROM messages WHERE thread_id = ?1 UNION SELECT d.recipient_id AS id FROM message_deliveries d " +
          "INNER JOIN messages m ON m.id = d.message_id WHERE m.thread_id = ?1 ORDER BY id ASC",
      )
      .bind(id)
      .all<{ id: string }>(),
  ]);
  const messages = rows.results ?? [];
  const decisions = await actionDecisionsForMessages(env.DB, messages.filter((m) => m.type === "action_proposal").map((m) => m.id));
  return json(200, {
    thread: { ...threadOut(t, Date.now()), participants: (parts.results ?? []).map((r) => r.id), message_count: messages.length },
    messages: messages.map((m) => ({ ...messageOut(m), owner_decision: decisions.get(m.id) ?? null })),
  });
}

function previewText(type: string, payloadJson: string): string {
  let p: Record<string, unknown> = {};
  try {
    const v = JSON.parse(payloadJson) as unknown;
    if (v !== null && typeof v === "object") p = v as Record<string, unknown>;
  } catch {
    p = {};
  }
  const pick = (...keys: string[]): string => {
    for (const k of keys) {
      const v = p[k];
      if (typeof v === "string" && v.trim().length > 0) return v.trim();
    }
    return "";
  };
  let text: string;
  switch (type) {
    case "propose_event":
      text = 'Proposed event "' + pick("title") + '"';
      break;
    case "free_busy_response":
      text = "Free/busy: " + pick("availability");
      break;
    case "list_update":
    case "plan_update":
    case "tracker_update":
      text = type.replace("_", " ") + ": " + pick("action") + (pick("text", "title", "name") ? " " + pick("text", "title", "name") : "");
      break;
    case "query_response":
      text = "Query response: " + pick("status") + (pick("answer") ? " - " + pick("answer") : "");
      break;
    case "action_proposal":
      text = "Action proposal: " + pick("summary", "action", "text");
      break;
    case "action_result":
      text = "Action result: " + pick("status") + (pick("summary") ? " - " + pick("summary") : "");
      break;
    default:
      text = pick("text", "summary", "subject");
  }
  return text.replace(/\s+/g, " ").slice(0, 160);
}

/** Human Threads viewer summary: participants, message count, and the latest message preview. */
async function humanThreadSummary(db: D1Database, t: ThreadRow, now: number) {
  const [countRow, last, parts] = await Promise.all([
    db.prepare("SELECT COUNT(*) AS n FROM messages WHERE thread_id = ?1").bind(t.id).first<{ n: number }>(),
    db.prepare("SELECT id, sender, recipient, type, payload, created_at FROM messages WHERE thread_id = ?1 ORDER BY seq DESC LIMIT 1")
      .bind(t.id)
      .first<{ id: string; sender: string; recipient: string; type: string; payload: string; created_at: number }>(),
    db
      .prepare(
        "SELECT sender AS id FROM messages WHERE thread_id = ?1 UNION SELECT d.recipient_id AS id FROM message_deliveries d " +
          "INNER JOIN messages m ON m.id = d.message_id WHERE m.thread_id = ?1 ORDER BY id ASC",
      )
      .bind(t.id)
      .all<{ id: string }>(),
  ]);
  return {
    ...threadOut(t, now),
    participants: (parts.results ?? []).map((r) => r.id),
    message_count: countRow?.n ?? 0,
    last_message_at: iso(last?.created_at ?? t.updated_at),
    last_message: last
      ? { id: last.id, from: last.sender, to: last.recipient, type: last.type, preview: previewText(last.type, last.payload), created_at: iso(last.created_at) }
      : null,
  };
}

export async function handleThreadsList(url: URL, env: Env, memberId?: string): Promise<Response> {
  const status = url.searchParams.get("status");
  if (status !== null && !["open", "resolved", "expired"].includes(status)) {
    return errorResponse(400, "invalid_request", "status must be open, resolved or expired");
  }
  const limit = parseLimit(url.searchParams.get("limit"), 50, 100);
  if (limit === null) return errorResponse(400, "invalid_request", "limit must be 1-100");
  const now = Date.now();
  let where = "1 = 1";
  if (status === "open") where = "threads.status = 'open' AND threads.expires_at > ?1";
  else if (status === "resolved") where = "threads.status = 'resolved'";
  else if (status === "expired") where = "threads.status = 'open' AND threads.expires_at <= ?1";
  if (memberId !== undefined) {
    const rows = await env.DB.prepare(
      "SELECT * FROM threads WHERE " +
        where +
        " AND EXISTS (SELECT 1 FROM messages m LEFT JOIN message_deliveries d ON d.message_id = m.id AND d.recipient_id = ?3 " +
        "WHERE m.thread_id = threads.id AND (m.sender = ?3 OR (d.recipient_id IS NOT NULL AND " +
        deliveredBy("?1") +
        "))) " +
        "ORDER BY updated_at DESC LIMIT ?2",
    )
      .bind(now, limit, memberId)
      .all<ThreadRow>();
    return json(200, { threads: (rows.results ?? []).map((t) => threadOut(t, now)) });
  }
  const rows = await env.DB.prepare("SELECT * FROM threads WHERE " + where + " ORDER BY updated_at DESC LIMIT ?2").bind(now, limit).all<ThreadRow>();
  return json(200, { threads: await Promise.all((rows.results ?? []).map((t) => humanThreadSummary(env.DB, t, now))) });
}

export async function handleThreadResolve(request: Request, env: Env, actor: { id: string; kind: "bot" | "human" }, id: string): Promise<Response> {
  if (!THREAD_ID_RE.test(id)) return errorResponse(404, "not_found", "thread not found");
  const body = await readJsonBody(request, threadResolveBody, true);
  if (!body.ok) return body.response;
  const t = await getThread(env.DB, id);
  if (!t) return errorResponse(404, "not_found", "thread not found");
  if (actor.kind === "bot" && !(await isThreadParticipant(env.DB, id, actor.id))) {
    return errorResponse(404, "not_found", "thread not found");
  }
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

export async function handleWhoami(env: Env, member: AuthenticatedMember): Promise<Response> {
  const readsPlanners = member.scopes.includes("planners:read");
  const [inboxRow, activeMembers, myHook, requests] = await Promise.all([
    env.DB.prepare(
      "SELECT COUNT(*) AS n FROM message_deliveries d INNER JOIN messages m ON m.id = d.message_id " +
        "WHERE d.recipient_id = ?1 AND d.status IN ('pending', 'pushed') AND m.expires_at > ?2 AND " +
        deliveredBy("?2"),
    )
      .bind(member.id, Date.now())
      .first<{ n: number }>(),
    listActiveMembers(env),
    resolveWebhookFor(env, member.id),
    readsPlanners ? visibleSpaces(env.DB, member).then((filter) => listRequests(env.DB, filter, "open", member.id, 100)) : [],
  ]);

  const memberSummaries = await Promise.all(
    activeMembers.map(async (m) => ({
      id: m.id,
      display_name: m.display_name,
      role: m.role,
      webhook_configured: (await resolveWebhookFor(env, m.id)) !== null,
    })),
  );

  const base: Record<string, unknown> = {
    member_id: member.id,
    display_name: member.display_name,
    role: member.role,
    scopes: member.scopes,
    webhook_configured: myHook !== null,
    pending_inbox_count: inboxRow?.n ?? 0,
    open_request_count: requests.length,
    members: memberSummaries,
  };

  // Backwards-compatible 2-peer fields when member is peer_a or peer_b.
  if (isLegacyPeer(member.id)) {
    const other = otherPeer(member.id);
    base.peer = member.id;
    base.other_peer = other;
    base.other_peer_webhook_configured = (await resolveWebhookFor(env, other)) !== null;
  }

  return json(200, base);
}

export async function cleanup(env: Env, now = Date.now()): Promise<void> {
  const s = settings(env);
  const cutoff = now - s.retentionSeconds * 1000;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM messages WHERE expires_at <= ?1").bind(cutoff),
    env.DB.prepare("DELETE FROM message_deliveries WHERE message_id NOT IN (SELECT id FROM messages)"),
    env.DB.prepare("DELETE FROM threads WHERE expires_at <= ?1").bind(cutoff),
    env.DB.prepare("DELETE FROM bot_activity WHERE created_at <= ?1").bind(now - Math.max(s.retentionSeconds, 2_592_000) * 1000),
    env.DB.prepare("DELETE FROM rate_limits WHERE window_start < ?1").bind(now - 3_600_000),
    env.DB.prepare("DELETE FROM pairing_codes WHERE expires_at <= ?1").bind(cutoff),
  ]);
}

