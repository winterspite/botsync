// Availability blocks ("Unavailable Fri-Sun") and the coverage / household request queue ("Can you take Tuesday pickup?").
import type { AuthenticatedMember } from "./auth";
import {
  assertMember,
  BLOCK_KIND_LABELS,
  notifyMembers,
  plannerReaders,
  requireAccess,
  spaceIdsJson,
  visibilityFor,
  type BlockKind,
  type VisibilityOf,
} from "./household";
import { checkRateLimit, settings } from "./messages";
import { blockCreateBody, blockPatchBody, householdRequestCreateBody, householdRequestRespondBody, memberIdSchema } from "./schemas";
import { requireScope, type Scope } from "./scopes";
import { checkCreateInSpace, readJsonBody, resolveCollectionFilter } from "./space";
import { audit, InvalidInputError, NotFoundError, type Actor, type SpaceFilter } from "./store";
import { errorResponse, iso, json, methodNotAllowed, UUID_RE } from "./util";

const SPACE_CLAUSE = "(?1 IS NULL OR space_id IN (SELECT value FROM json_each(?1)))";
const MAX_BLOCK_MS = 366 * 86_400_000;

// ---- Availability blocks ----------------------------------------------------

interface BlockRow {
  id: string;
  space_id: string;
  member_id: string;
  label: string;
  kind: BlockKind;
  starts_at: string;
  ends_at: string;
  notes: string | null;
  created_by: string;
  updated_by: string;
  created_at: number;
  updated_at: number;
}

/** A block as the viewer may see it: free_busy hides the label and notes, none hides the block. */
function blockOut(r: BlockRow, visibility: VisibilityOf) {
  const level = visibility(r.member_id);
  if (level === "none") return null;
  const masked = level === "free_busy";
  return {
    ...r,
    label: masked ? BLOCK_KIND_LABELS[r.kind] : r.label,
    notes: masked ? null : r.notes,
    masked,
    created_at: iso(r.created_at),
    updated_at: iso(r.updated_at),
  };
}

function assertBlockRange(startsAt: string, endsAt: string): void {
  const length = Date.parse(endsAt) - Date.parse(startsAt);
  if (length <= 0) throw new InvalidInputError("ends_at must be after starts_at");
  if (length > MAX_BLOCK_MS) throw new InvalidInputError("a block can be at most a year long");
}

async function getBlock(db: D1Database, id: string): Promise<BlockRow> {
  const row = await db.prepare("SELECT * FROM availability_blocks WHERE id = ?1").bind(id).first<BlockRow>();
  if (!row) throw new NotFoundError("availability block not found");
  return row;
}

/** Each member's calendar is their own: bots manage only their own blocks, except owner-role bots. */
function canManageBlocksOf(member: AuthenticatedMember | undefined, memberId: string): boolean {
  return !member || member.id === memberId || member.role === "owner";
}

// The audit log is readable by other bots, so entries name the kind of block, never its label.
const blockSummary = (verb: string, r: { kind: BlockKind }) => verb + " availability block (" + BLOCK_KIND_LABELS[r.kind].toLowerCase() + ")";

async function handleBlocks(
  request: Request,
  env: Env,
  actor: Actor,
  seg: string[],
  url: URL,
  scopes: readonly Scope[] | undefined,
  member: AuthenticatedMember | undefined,
): Promise<Response> {
  const db = env.DB;
  const method = request.method.toUpperCase();
  const visibility = await visibilityFor(db, member);

  if (seg.length === 0) {
    if (method === "GET") {
      const denied = requireScope(scopes, "planners:read");
      if (denied) return denied;
      const cf = await resolveCollectionFilter(db, url, member);
      if (!cf.ok) return cf.response;
      const memberId = url.searchParams.get("member_id");
      if (memberId !== null && !memberIdSchema.safeParse(memberId).success) return errorResponse(400, "invalid_request", "invalid member_id");
      const includePast = url.searchParams.get("include_past") === "true";
      const rows = await db
        .prepare(
          "SELECT * FROM availability_blocks WHERE " + SPACE_CLAUSE + " AND (?2 IS NULL OR member_id = ?2) AND (?3 = 1 OR unixepoch(ends_at) > ?4) ORDER BY unixepoch(starts_at) ASC LIMIT 500",
        )
        .bind(spaceIdsJson(cf.filter), memberId, includePast ? 1 : 0, Math.floor(Date.now() / 1000))
        .all<BlockRow>();
      return json(200, { blocks: (rows.results ?? []).flatMap((r) => blockOut(r, visibility) ?? []) });
    }
    if (method !== "POST") return methodNotAllowed("GET, POST");
    const denied = requireScope(scopes, "planners:write");
    if (denied) return denied;
    const b = await readJsonBody(request, blockCreateBody);
    if (!b.ok) return b.response;
    const v = b.value;
    const sc = await checkCreateInSpace(db, member, v.space_id, "use");
    if (!sc.ok) return sc.response;
    const memberId = v.member_id ?? member?.id;
    if (!memberId) throw new InvalidInputError("member_id is required");
    if (!canManageBlocksOf(member, memberId)) return errorResponse(403, "forbidden", "bots can only manage their own availability");
    await assertMember(env, "member_id", memberId);
    assertBlockRange(v.starts_at, v.ends_at);
    const id = crypto.randomUUID();
    await db
      .prepare(
        "INSERT INTO availability_blocks (id, space_id, member_id, label, kind, starts_at, ends_at, notes, created_by, updated_by, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9, ?10, ?10)",
      )
      .bind(id, sc.spaceId, memberId, v.label ?? BLOCK_KIND_LABELS[v.kind], v.kind, v.starts_at, v.ends_at, v.notes ?? null, actor.id, Date.now())
      .run();
    await audit(db, actor, "block.create", "availability_block", id, blockSummary("Added", v), { space_id: sc.spaceId, member_id: memberId });
    return json(201, { block: blockOut(await getBlock(db, id), visibility) });
  }

  const id = seg[0];
  if (seg.length !== 1 || !id || !UUID_RE.test(id)) return errorResponse(404, "not_found", "not found");
  if (!["GET", "PATCH", "DELETE"].includes(method)) return methodNotAllowed("GET, PATCH, DELETE");
  const scope: Scope = method === "GET" ? "planners:read" : "planners:write";
  const scopeDenied = requireScope(scopes, scope);
  if (scopeDenied) return scopeDenied;
  const row = await getBlock(db, id);
  const denied = await requireAccess(db, scopes, member, scope, row.space_id, method === "GET" ? "view" : "use");
  if (denied) return denied;
  if (method === "GET") {
    const block = blockOut(row, visibility);
    return block ? json(200, { block }) : errorResponse(404, "not_found", "availability block not found");
  }
  if (!canManageBlocksOf(member, row.member_id)) return errorResponse(403, "forbidden", "bots can only manage their own availability");
  if (method === "DELETE") {
    await db.prepare("DELETE FROM availability_blocks WHERE id = ?1").bind(id).run();
    await audit(db, actor, "block.delete", "availability_block", id, blockSummary("Removed", row), { member_id: row.member_id });
    return json(200, { deleted: true, id });
  }
  const b = await readJsonBody(request, blockPatchBody);
  if (!b.ok) return b.response;
  const next = { ...row, ...b.value };
  assertBlockRange(next.starts_at, next.ends_at);
  await db
    .prepare("UPDATE availability_blocks SET label = ?2, kind = ?3, starts_at = ?4, ends_at = ?5, notes = ?6, updated_by = ?7, updated_at = ?8 WHERE id = ?1")
    .bind(id, next.label, next.kind, next.starts_at, next.ends_at, next.notes, actor.id, Date.now())
    .run();
  await audit(db, actor, "block.update", "availability_block", id, blockSummary("Updated", next), { member_id: row.member_id });
  return json(200, { block: blockOut(await getBlock(db, id), visibility) });
}

// ---- Household requests -----------------------------------------------------

export type RequestStatus = "open" | "accepted" | "declined";

interface HouseholdRequestRow {
  id: string;
  space_id: string;
  from_member: string | null;
  to_member: string | null;
  kind: string;
  title: string;
  notes: string | null;
  starts_at: string | null;
  ends_at: string | null;
  status: RequestStatus;
  declined_by: string;
  responded_by: string | null;
  responded_at: number | null;
  response_note: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
}

const requestOut = (r: HouseholdRequestRow) => ({
  ...r,
  declined_by: JSON.parse(r.declined_by) as string[],
  responded_at: iso(r.responded_at),
  created_at: iso(r.created_at),
  updated_at: iso(r.updated_at),
});

/** Newest first. forMember keeps requests that member can answer: sent to them, or to anyone and not already passed on. */
export async function listRequests(db: D1Database, filter: SpaceFilter, status: RequestStatus | "all", forMember: string | null, limit: number) {
  const rows = await db
    .prepare(
      "SELECT * FROM household_requests WHERE " + SPACE_CLAUSE + " AND (?2 = 'all' OR status = ?2) AND (?3 IS NULL OR to_member = ?3 OR " +
        "(to_member IS NULL AND from_member IS NOT ?3 AND NOT EXISTS (SELECT 1 FROM json_each(declined_by) WHERE value = ?3))) ORDER BY created_at DESC LIMIT ?4",
    )
    .bind(spaceIdsJson(filter), status, forMember, limit)
    .all<HouseholdRequestRow>();
  return (rows.results ?? []).map(requestOut);
}

export async function countOpenRequests(db: D1Database, filter: SpaceFilter): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM household_requests WHERE " + SPACE_CLAUSE + " AND status = 'open'").bind(spaceIdsJson(filter)).first<{ n: number }>();
  return row?.n ?? 0;
}

async function getRequest(db: D1Database, id: string): Promise<HouseholdRequestRow> {
  const row = await db.prepare("SELECT * FROM household_requests WHERE id = ?1").bind(id).first<HouseholdRequestRow>();
  if (!row) throw new NotFoundError("request not found");
  return row;
}

/** Pushes the event to webhooks that can act on it. Members without a webhook see it in GET /requests. */
async function push(env: Env, event: "created" | "responded", r: HouseholdRequestRow, memberIds: string[]): Promise<string[]> {
  return notifyMembers(env, memberIds, r.id, { type: "botsync.household_request", event, request: requestOut(r) }, settings(env).webhookTimeoutMs);
}

async function rateLimited(env: Env, member: AuthenticatedMember | undefined): Promise<Response | null> {
  if (!member) return null;
  const retry = await checkRateLimit(env, member.id, settings(env).rateLimitPerMinute, Date.now());
  return retry === null ? null : errorResponse(429, "rate_limited", "rate limit exceeded", { "Retry-After": String(retry) });
}

async function respond(request: Request, env: Env, actor: Actor, row: HouseholdRequestRow, member: AuthenticatedMember | undefined): Promise<Response> {
  const db = env.DB;
  const b = await readJsonBody(request, householdRequestRespondBody);
  if (!b.ok) return b.response;
  const { decision, note, notify } = b.value;
  if (member && b.value.member_id !== undefined && b.value.member_id !== member.id) {
    return errorResponse(403, "forbidden", "bots can only respond as themselves");
  }
  // Humans may say which member is answering; otherwise their own email is recorded.
  const responder = member?.id ?? b.value.member_id ?? null;
  if (!member) await assertMember(env, "member_id", responder);
  if (responder !== null && responder === row.from_member) return errorResponse(403, "forbidden", "a request cannot be answered by the member who made it");
  if (responder !== null && row.to_member !== null && row.to_member !== responder) {
    return errorResponse(403, "forbidden", "this request is for another member");
  }
  const limited = await rateLimited(env, member);
  if (limited) return limited;

  const answered = () => errorResponse(409, "already_answered", "this request was already answered");
  const now = Date.now();
  // "Anyone" requests stay open until somebody accepts or every member who could help has passed.
  if (decision === "declined" && row.to_member === null && responder !== null) {
    const passed = await db
      .prepare(
        "UPDATE household_requests SET declined_by = json_insert(declined_by, '$[#]', ?2), updated_at = ?3 WHERE id = ?1 AND status = 'open' " +
          "AND NOT EXISTS (SELECT 1 FROM json_each(declined_by) WHERE value = ?2)",
      )
      .bind(row.id, responder, now)
      .run();
    const after = await getRequest(db, row.id);
    if (after.status !== "open") return answered();
    const declined = new Set(JSON.parse(after.declined_by) as string[]);
    const candidates = (await plannerReaders(env, row.space_id)).filter((m) => m.id !== row.from_member);
    if (candidates.some((m) => !declined.has(m.id))) {
      if (passed.meta.changes > 0) await audit(db, actor, "request.pass", "household_request", row.id, 'Passed on "' + row.title + '"', { member_id: responder });
      return json(200, { request: requestOut(after), notified: [] });
    }
  }
  const updated = await db
    .prepare("UPDATE household_requests SET status = ?2, responded_by = ?3, responded_at = ?4, response_note = ?5, updated_at = ?4 WHERE id = ?1 AND status = 'open'")
    .bind(row.id, decision, responder ?? actor.id, now, note ?? null)
    .run();
  if (updated.meta.changes === 0) return answered();
  await audit(db, actor, "request." + decision, "household_request", row.id, (decision === "accepted" ? "Accepted" : "Declined") + ' "' + row.title + '"', {
    member_id: responder,
  });
  const after = await getRequest(db, row.id);
  const tell = notify && row.from_member !== null ? (await plannerReaders(env, row.space_id)).filter((m) => m.id === row.from_member).map((m) => m.id) : [];
  return json(200, { request: requestOut(after), notified: await push(env, "responded", after, tell) });
}

async function handleRequests(
  request: Request,
  env: Env,
  actor: Actor,
  seg: string[],
  url: URL,
  scopes: readonly Scope[] | undefined,
  member: AuthenticatedMember | undefined,
): Promise<Response> {
  const db = env.DB;
  const method = request.method.toUpperCase();

  if (seg.length === 0) {
    if (method === "GET") {
      const denied = requireScope(scopes, "planners:read");
      if (denied) return denied;
      const cf = await resolveCollectionFilter(db, url, member);
      if (!cf.ok) return cf.response;
      const status = url.searchParams.get("status") ?? "open";
      if (status !== "open" && status !== "accepted" && status !== "declined" && status !== "all") {
        return errorResponse(400, "invalid_request", "status must be open, accepted, declined, or all");
      }
      const forParam = url.searchParams.get("for");
      const forMember = forParam === "me" ? (member?.id ?? null) : forParam;
      if (forMember !== null && !memberIdSchema.safeParse(forMember).success) return errorResponse(400, "invalid_request", "for must be me or a member id");
      return json(200, { requests: await listRequests(db, cf.filter, status, forMember, 200), open_count: await countOpenRequests(db, cf.filter) });
    }
    if (method !== "POST") return methodNotAllowed("GET, POST");
    const denied = requireScope(scopes, "planners:write");
    if (denied) return denied;
    const b = await readJsonBody(request, householdRequestCreateBody);
    if (!b.ok) return b.response;
    const v = b.value;
    const sc = await checkCreateInSpace(db, member, v.space_id, "use");
    if (!sc.ok) return sc.response;
    if (member && v.from_member !== undefined && v.from_member !== member.id) return errorResponse(403, "forbidden", "bots can only make requests as themselves");
    const from = member?.id ?? v.from_member ?? null;
    if (!member) await assertMember(env, "from_member", from);
    const readers = await plannerReaders(env, sc.spaceId);
    if (v.to_member) {
      if (v.to_member === from) throw new InvalidInputError("to_member must be someone else");
      if (!readers.some((m) => m.id === v.to_member)) {
        throw new InvalidInputError("to_member must be a member who can read planners in this space");
      }
    }
    const limited = await rateLimited(env, member);
    if (limited) return limited;
    const id = crypto.randomUUID();
    await db
      .prepare(
        "INSERT INTO household_requests (id, space_id, from_member, to_member, kind, title, notes, starts_at, ends_at, created_by, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)",
      )
      .bind(id, sc.spaceId, from, v.to_member ?? null, v.kind, v.title, v.notes ?? null, v.starts_at ?? null, v.ends_at ?? null, actor.id, Date.now())
      .run();
    await audit(db, actor, "request.create", "household_request", id, 'Asked "' + v.title + '"', { space_id: sc.spaceId, to_member: v.to_member ?? null, kind: v.kind });
    const row = await getRequest(db, id);
    const tell = v.notify ? readers.map((m) => m.id).filter((m) => m !== from && (!v.to_member || m === v.to_member)) : [];
    return json(201, { request: requestOut(row), notified: await push(env, "created", row, tell) });
  }

  const id = seg[0];
  const responding = seg.length === 2 && seg[1] === "respond";
  if (!id || !UUID_RE.test(id) || (seg.length !== 1 && !responding)) return errorResponse(404, "not_found", "not found");
  if (responding ? method !== "POST" : method !== "GET" && method !== "DELETE") return methodNotAllowed(responding ? "POST" : "GET, DELETE");
  const scope: Scope = method === "GET" ? "planners:read" : "planners:write";
  const scopeDenied = requireScope(scopes, scope);
  if (scopeDenied) return scopeDenied;
  const row = await getRequest(db, id);
  const denied = await requireAccess(db, scopes, member, scope, row.space_id, method === "GET" ? "view" : "use");
  if (denied) return denied;
  if (method === "GET") return json(200, { request: requestOut(row) });
  if (responding) return respond(request, env, actor, row, member);
  if (member && row.from_member !== member.id) return errorResponse(403, "forbidden", "bots can only withdraw their own requests");
  await db.prepare("DELETE FROM household_requests WHERE id = ?1").bind(id).run();
  await audit(db, actor, "request.withdraw", "household_request", id, 'Withdrew "' + row.title + '"');
  return json(200, { deleted: true, id });
}

/** Handles /availability-blocks and /requests under prefix ("/api" or "/api/bot"). Returns null for other paths. */
export async function handleCoordination(
  request: Request,
  env: Env,
  actor: Actor,
  prefix: string,
  url: URL,
  scopes?: readonly Scope[],
  member?: AuthenticatedMember,
): Promise<Response | null> {
  if (!url.pathname.startsWith(prefix + "/")) return null;
  const [resource, ...seg] = url.pathname.slice(prefix.length + 1).split("/").filter((s) => s.length > 0);
  if (resource === "availability-blocks") return handleBlocks(request, env, actor, seg, url, scopes, member);
  if (resource === "requests") return handleRequests(request, env, actor, seg, url, scopes, member);
  return null;
}
