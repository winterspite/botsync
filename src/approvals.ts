// Human Approvals inbox (Cloudflare Access UI API): pending action_proposal messages and pending
// event proposals (Planners in 'proposed' status), with Approve / Decline decisions recorded in D1
// and the audit log. Decisions never insert bot-to-bot messages, so bot protocol semantics are unchanged.
import { approvalDecisionBody } from "./schemas";
import { readJsonBody } from "./space";
import { audit, type Actor } from "./store";
import { errorResponse, iso, json, parseLimit, UUID_RE } from "./util";

export const APPROVAL_KINDS = ["action_proposal", "event_proposal"] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];
export type Decision = "approved" | "declined";

interface DecisionRow {
  kind: ApprovalKind;
  subject_id: string;
  decision: Decision;
  decided_by: string;
  decided_at: number;
}

interface ProposalMessageRow {
  id: string;
  sender: string;
  recipient: string;
  payload: string;
  thread_id: string;
  created_at: number;
  expires_at: number;
}

interface ProposedPlannerRow {
  id: string;
  title: string;
  notes: string | null;
  starts_at: string | null;
  ends_at: string | null;
  location: string | null;
  status: string;
  version: number;
  created_by: string;
  created_at: number;
}

function decisionOut(d: { decision: Decision; decided_by: string; decided_at: number } | null | undefined) {
  return d ? { decision: d.decision, decided_by: d.decided_by, decided_at: iso(d.decided_at) } : null;
}

function parsePayload(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw) as unknown;
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim().length > 0 ? v : null);

async function recipientsOf(db: D1Database, messageId: string): Promise<string[]> {
  const rows = await db
    .prepare("SELECT recipient_id FROM message_deliveries WHERE message_id = ?1 ORDER BY recipient_id ASC")
    .bind(messageId)
    .all<{ recipient_id: string }>();
  return (rows.results ?? []).map((r) => r.recipient_id);
}

async function actionProposalOut(db: D1Database, m: ProposalMessageRow) {
  const p = parsePayload(m.payload);
  const summary = str(p.summary) ?? str(p.action) ?? str(p.text) ?? "Action proposal";
  return {
    kind: "action_proposal" as const,
    id: m.id,
    proposed_by: m.sender,
    recipients: await recipientsOf(db, m.id),
    thread_id: m.thread_id,
    summary: summary.slice(0, 500),
    details: {
      action: str(p.action),
      target: str(p.target),
      text: str(p.text),
      parameters: p.parameters !== undefined && p.parameters !== null && typeof p.parameters === "object" ? p.parameters : null,
    },
    requires_owner_confirmation: true,
    created_at: iso(m.created_at),
    expires_at: iso(m.expires_at),
  };
}

function eventProposalOut(p: ProposedPlannerRow, proposedBy: string | null) {
  return {
    kind: "event_proposal" as const,
    id: p.id,
    proposed_by: proposedBy ?? p.created_by,
    summary: p.title,
    details: {
      title: p.title,
      starts_at: p.starts_at,
      ends_at: p.ends_at,
      location: p.location,
      notes: p.notes,
    },
    planner_status: p.status,
    version: p.version,
    created_at: iso(p.created_at),
  };
}

/** Bot that sent the propose_event which created/marked this planner, if any. */
async function eventProposer(db: D1Database, plannerId: string): Promise<string | null> {
  const row = await db
    .prepare(
      "SELECT sender FROM messages WHERE type = 'propose_event' AND applied_entity_type = 'planner' AND applied_entity_id = ?1 ORDER BY seq DESC LIMIT 1",
    )
    .bind(plannerId)
    .first<{ sender: string }>();
  return row?.sender ?? null;
}

const PENDING_ACTIONS_WHERE =
  "m.type = 'action_proposal' AND m.expires_at > ?1 AND (m.deliver_at IS NULL OR m.deliver_at <= ?1) AND NOT EXISTS " +
  "(SELECT 1 FROM owner_decisions d WHERE d.kind = 'action_proposal' AND d.subject_id = m.id)";

export async function handleApprovalsList(url: URL, env: Env): Promise<Response> {
  for (const k of url.searchParams.keys()) {
    if (k !== "limit") return errorResponse(400, "invalid_request", "unknown query parameter");
  }
  const limit = parseLimit(url.searchParams.get("limit"), 50, 100);
  if (limit === null) return errorResponse(400, "invalid_request", "limit must be 1-100");
  const db = env.DB;
  const now = Date.now();

  const [actions, events, actionCount, eventCount] = await Promise.all([
    db
      .prepare("SELECT m.id, m.sender, m.recipient, m.payload, m.thread_id, m.created_at, m.expires_at FROM messages m WHERE " + PENDING_ACTIONS_WHERE + " ORDER BY m.seq DESC LIMIT ?2")
      .bind(now, limit)
      .all<ProposalMessageRow>(),
    db
      .prepare("SELECT * FROM planners WHERE status = 'proposed' ORDER BY created_at DESC LIMIT ?1")
      .bind(limit)
      .all<ProposedPlannerRow>(),
    db.prepare("SELECT COUNT(*) AS n FROM messages m WHERE " + PENDING_ACTIONS_WHERE).bind(now).first<{ n: number }>(),
    db.prepare("SELECT COUNT(*) AS n FROM planners WHERE status = 'proposed'").first<{ n: number }>(),
  ]);

  const approvals = [
    ...(await Promise.all((actions.results ?? []).map((m) => actionProposalOut(db, m)))),
    ...(await Promise.all((events.results ?? []).map(async (p) => eventProposalOut(p, await eventProposer(db, p.id))))),
  ].sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));

  const pendingActions = actionCount?.n ?? 0;
  const pendingEvents = eventCount?.n ?? 0;
  return json(200, {
    approvals,
    pending_count: pendingActions + pendingEvents,
    pending_action_proposals: pendingActions,
    pending_event_proposals: pendingEvents,
  });
}

async function getDecision(db: D1Database, kind: ApprovalKind, subjectId: string): Promise<DecisionRow | null> {
  return db
    .prepare("SELECT * FROM owner_decisions WHERE kind = ?1 AND subject_id = ?2")
    .bind(kind, subjectId)
    .first<DecisionRow>();
}

async function decideActionProposal(env: Env, actor: Actor, id: string, decision: Decision): Promise<Response> {
  const db = env.DB;
  const now = Date.now();
  const m = await db
    .prepare("SELECT id, sender, recipient, payload, thread_id, created_at, expires_at FROM messages WHERE id = ?1 AND type = 'action_proposal' AND (deliver_at IS NULL OR deliver_at <= ?2)")
    .bind(id, now)
    .first<ProposalMessageRow>();
  if (!m || m.expires_at <= now) return errorResponse(404, "not_found", "approval not found");

  const existing = await getDecision(db, "action_proposal", id);
  if (existing) {
    if (existing.decision !== decision) {
      return errorResponse(409, "already_decided", "this proposal was already " + existing.decision, {}, { decision: decisionOut(existing) });
    }
    return json(200, { kind: "action_proposal", id, decision: decisionOut(existing), already_decided: true });
  }

  const inserted = await db
    .prepare(
      "INSERT INTO owner_decisions (kind, subject_id, decision, decided_by, decided_at) VALUES ('action_proposal', ?1, ?2, ?3, ?4) ON CONFLICT (kind, subject_id) DO NOTHING",
    )
    .bind(id, decision, actor.id, now)
    .run();
  const stored = await getDecision(db, "action_proposal", id);
  if (inserted.meta.changes === 0) {
    if (stored && stored.decision !== decision) {
      return errorResponse(409, "already_decided", "this proposal was already " + stored.decision, {}, { decision: decisionOut(stored) });
    }
    return json(200, { kind: "action_proposal", id, decision: decisionOut(stored), already_decided: true });
  }
  const summary = (await actionProposalOut(db, m)).summary;
  await audit(db, actor, "approval." + decision, "message", id, (decision === "approved" ? "Approved" : "Declined") + ' action proposal "' + summary.slice(0, 120) + '"', {
    kind: "action_proposal",
    decision,
    proposed_by: m.sender,
    thread_id: m.thread_id,
  });
  return json(200, { kind: "action_proposal", id, decision: decisionOut(stored), already_decided: false });
}

async function decideEventProposal(env: Env, actor: Actor, id: string, decision: Decision): Promise<Response> {
  const db = env.DB;
  const p = await db.prepare("SELECT * FROM planners WHERE id = ?1").bind(id).first<ProposedPlannerRow>();
  if (!p) return errorResponse(404, "not_found", "approval not found");
  const target = decision === "approved" ? "confirmed" : "cancelled";
  const existing = await getDecision(db, "event_proposal", id);

  if (p.status !== "proposed") {
    // Idempotent when the planner already holds the status this decision maps to and the recorded decision agrees.
    if (p.status === target && (!existing || existing.decision === decision)) {
      return json(200, {
        kind: "event_proposal",
        id,
        decision: decisionOut(existing) ?? { decision, decided_by: null, decided_at: null },
        planner_status: p.status,
        already_decided: true,
      });
    }
    return errorResponse(409, "already_decided", "this event proposal is already " + p.status, {}, { planner_status: p.status });
  }

  const now = Date.now();
  // Same transition as PATCH /api/planners/:id { status }, guarded so concurrent decisions cannot both win.
  const updated = await db
    .prepare("UPDATE planners SET status = ?2, version = version + 1, updated_by = ?3, updated_at = ?4 WHERE id = ?1 AND status = 'proposed'")
    .bind(id, target, actor.id, now)
    .run();
  if (updated.meta.changes === 0) {
    const current = await db.prepare("SELECT status FROM planners WHERE id = ?1").bind(id).first<{ status: string }>();
    return errorResponse(409, "already_decided", "this event proposal is already " + (current?.status ?? "decided"), {}, { planner_status: current?.status ?? null });
  }
  await db
    .prepare(
      "INSERT INTO owner_decisions (kind, subject_id, decision, decided_by, decided_at) VALUES ('event_proposal', ?1, ?2, ?3, ?4) " +
        "ON CONFLICT (kind, subject_id) DO UPDATE SET decision = excluded.decision, decided_by = excluded.decided_by, decided_at = excluded.decided_at",
    )
    .bind(id, decision, actor.id, now)
    .run();
  await audit(db, actor, "approval." + decision, "planner", id, (decision === "approved" ? "Approved" : "Declined") + ' event proposal "' + p.title.slice(0, 120) + '" (planner ' + target + ")", {
    kind: "event_proposal",
    decision,
    planner_status: target,
    proposed_by: (await eventProposer(db, id)) ?? p.created_by,
  });
  const stored = await getDecision(db, "event_proposal", id);
  return json(200, { kind: "event_proposal", id, decision: decisionOut(stored), planner_status: target, already_decided: false });
}

export async function handleApprovalDecision(request: Request, env: Env, actor: Actor, kind: string, id: string): Promise<Response> {
  if (!(APPROVAL_KINDS as readonly string[]).includes(kind) || !UUID_RE.test(id)) {
    return errorResponse(404, "not_found", "approval not found");
  }
  const body = await readJsonBody(request, approvalDecisionBody);
  if (!body.ok) return body.response;
  return kind === "action_proposal"
    ? decideActionProposal(env, actor, id, body.value.decision)
    : decideEventProposal(env, actor, id, body.value.decision);
}

/** Owner decisions for action proposals in a thread, keyed by message id (for the human Threads viewer). */
export async function actionDecisionsForMessages(
  db: D1Database,
  messageIds: string[],
): Promise<Map<string, { decision: Decision; decided_by: string; decided_at: string | null }>> {
  const out = new Map<string, { decision: Decision; decided_by: string; decided_at: string | null }>();
  // Chunked IN queries keep the bound-parameter count well under D1 limits.
  for (let i = 0; i < messageIds.length; i += 50) {
    const chunk = messageIds.slice(i, i + 50);
    const placeholders = chunk.map((_, j) => "?" + (j + 1)).join(", ");
    const rows = await db
      .prepare(
        "SELECT subject_id, decision, decided_by, decided_at FROM owner_decisions WHERE kind = 'action_proposal' AND subject_id IN (" + placeholders + ")",
      )
      .bind(...chunk)
      .all<{ subject_id: string; decision: Decision; decided_by: string; decided_at: number }>();
    for (const r of rows.results ?? []) {
      out.set(r.subject_id, { decision: r.decision, decided_by: r.decided_by, decided_at: iso(r.decided_at) });
    }
  }
  return out;
}
