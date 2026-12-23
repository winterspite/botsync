// Scoped Spaces management and per-space role enforcement (view / use / edit).
import { botApiConfigured, isLegacyPeer, type AuthenticatedMember, type MemberRow } from "./auth";
import { spaceCreateBody, spaceMemberPutBody, spacePatchBody } from "./schemas";
import { readJsonBody } from "./space";
import { audit, NotFoundError, type Actor } from "./store";
import { errorResponse, iso, json } from "./util";

export const DEFAULT_SPACE_ID = "household";
export const SPACE_ROLES = ["view", "use", "edit"] as const;
export type SpaceRole = (typeof SPACE_ROLES)[number];

const SPACE_ROLE_RANK: Record<SpaceRole, number> = {
  view: 1,
  use: 2,
  edit: 3,
};

export function isValidSpaceRole(raw: unknown): raw is SpaceRole {
  return typeof raw === "string" && (SPACE_ROLES as readonly string[]).includes(raw);
}

export function spaceRoleSatisfies(actual: SpaceRole | null, required: SpaceRole): boolean {
  if (actual === null) return false;
  return SPACE_ROLE_RANK[actual] >= SPACE_ROLE_RANK[required];
}

export class SpaceAccessError extends Error {
  constructor(
    public readonly code: "space_access_denied" | "insufficient_space_role",
    message: string,
    public readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export interface SpaceRow {
  id: string;
  name: string;
  description: string | null;
  icon: string | null;
  is_default: number;
  created_at: number;
  updated_at: number;
}

interface SpaceMemberRow {
  space_id: string;
  member_id: string;
  role: string;
  added_at: number;
}

export function slugifySpaceId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug.length > 0 ? slug : "space";
}

export async function spaceExists(db: D1Database, spaceId: string): Promise<boolean> {
  const row = await db.prepare("SELECT 1 AS ok FROM spaces WHERE id = ?1").bind(spaceId).first<{ ok: number }>();
  return row !== null;
}

export async function requireSpaceRow(db: D1Database, spaceId: string): Promise<SpaceRow> {
  const row = await db.prepare("SELECT * FROM spaces WHERE id = ?1").bind(spaceId).first<SpaceRow>();
  if (!row) throw new NotFoundError("space not found");
  return row;
}

/**
 * Resolves all spaces a bot member can access and its effective SpaceRole in each.
 * - Explicit rows in space_members are authoritative.
 * - Legacy env-only peers (source === "env") without an explicit household row keep default 'edit'
 *   access to 'household' for 100% backwards compatibility, and no access to other spaces unless added.
 */
export async function getMemberSpaceRoles(db: D1Database, member: AuthenticatedMember): Promise<Map<string, SpaceRole>> {
  const rows = await db
    .prepare("SELECT space_id, role FROM space_members WHERE member_id = ?1")
    .bind(member.id)
    .all<{ space_id: string; role: string }>();
  const map = new Map<string, SpaceRole>();
  for (const r of rows.results ?? []) {
    if (isValidSpaceRole(r.role)) map.set(r.space_id, r.role);
  }
  if (member.source === "env" && !map.has(DEFAULT_SPACE_ID)) {
    const hasDefault = await spaceExists(db, DEFAULT_SPACE_ID);
    if (hasDefault) map.set(DEFAULT_SPACE_ID, "edit");
  }
  return map;
}

export async function getMemberSpaceRole(
  db: D1Database,
  member: AuthenticatedMember,
  spaceId: string,
): Promise<SpaceRole | null> {
  const row = await db
    .prepare("SELECT role FROM space_members WHERE space_id = ?1 AND member_id = ?2")
    .bind(spaceId, member.id)
    .first<{ role: string }>();
  if (row && isValidSpaceRole(row.role)) return row.role;
  if (member.source === "env" && spaceId === DEFAULT_SPACE_ID) {
    return (await spaceExists(db, DEFAULT_SPACE_ID)) ? "edit" : null;
  }
  return null;
}

/** Enforces that a bot member has at least the required SpaceRole in spaceId. Humans (member === undefined) pass. */
export async function requireSpaceRole(
  db: D1Database,
  member: AuthenticatedMember | undefined,
  spaceId: string,
  required: SpaceRole,
): Promise<Response | null> {
  if (!member) return null;
  const role = await getMemberSpaceRole(db, member, spaceId);
  if (role === null) {
    return errorResponse(403, "space_access_denied", "no access to this space");
  }
  if (!spaceRoleSatisfies(role, required)) {
    return errorResponse(
      403,
      "insufficient_space_role",
      "space role '" + required + "' is required",
      {},
      { required_role: required, current_role: role },
    );
  }
  return null;
}

/** Same check as requireSpaceRole, throwing SpaceAccessError for non-HTTP callers like applyMessage. */
export async function assertSpaceRole(
  db: D1Database,
  member: AuthenticatedMember | undefined,
  spaceId: string,
  required: SpaceRole,
): Promise<void> {
  if (!member) return;
  const role = await getMemberSpaceRole(db, member, spaceId);
  if (role === null) {
    throw new SpaceAccessError("space_access_denied", "no access to this space");
  }
  if (!spaceRoleSatisfies(role, required)) {
    throw new SpaceAccessError("insufficient_space_role", "space role '" + required + "' is required", {
      required_role: required,
      current_role: role,
    });
  }
}

async function getSpaceCounts(db: D1Database) {
  const [lists, planners, trackers, members] = await Promise.all([
    db.prepare("SELECT space_id, COUNT(*) AS cnt FROM lists WHERE archived = 0 GROUP BY space_id").all<{ space_id: string; cnt: number }>(),
    db.prepare("SELECT space_id, COUNT(*) AS cnt FROM planners GROUP BY space_id").all<{ space_id: string; cnt: number }>(),
    db.prepare("SELECT space_id, COUNT(*) AS cnt FROM trackers GROUP BY space_id").all<{ space_id: string; cnt: number }>(),
    db.prepare("SELECT space_id, COUNT(*) AS cnt FROM space_members GROUP BY space_id").all<{ space_id: string; cnt: number }>(),
  ]);
  const toMap = (rows: { space_id: string; cnt: number }[] | undefined) => {
    const m = new Map<string, number>();
    for (const r of rows ?? []) m.set(r.space_id, Number(r.cnt));
    return m;
  };
  return {
    lists: toMap(lists.results),
    planners: toMap(planners.results),
    trackers: toMap(trackers.results),
    members: toMap(members.results),
  };
}

function spaceOut(
  r: SpaceRow,
  counts: { lists: Map<string, number>; planners: Map<string, number>; trackers: Map<string, number>; members: Map<string, number> },
  role?: SpaceRole,
) {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    icon: r.icon,
    is_default: r.is_default === 1,
    list_count: counts.lists.get(r.id) ?? 0,
    planner_count: counts.planners.get(r.id) ?? 0,
    tracker_count: counts.trackers.get(r.id) ?? 0,
    member_count: counts.members.get(r.id) ?? 0,
    ...(role !== undefined ? { role } : {}),
    created_at: iso(r.created_at),
    updated_at: iso(r.updated_at),
  };
}

async function allocateSpaceId(db: D1Database, requested: string | undefined, name: string): Promise<string | null> {
  if (requested) {
    return (await spaceExists(db, requested)) ? null : requested;
  }
  const base = slugifySpaceId(name);
  if (!(await spaceExists(db, base))) return base;
  for (let i = 2; i <= 50; i++) {
    const candidate = (base.slice(0, 58) + "-" + i).slice(0, 64);
    if (!(await spaceExists(db, candidate))) return candidate;
  }
  return base.slice(0, 48) + "-" + crypto.randomUUID().slice(0, 8);
}

// ---- Human UI handlers (/api/spaces...) -------------------------------------

export async function handleSpacesList(env: Env): Promise<Response> {
  const [rows, counts] = await Promise.all([
    env.DB.prepare("SELECT * FROM spaces ORDER BY is_default DESC, created_at ASC, id ASC LIMIT 200").all<SpaceRow>(),
    getSpaceCounts(env.DB),
  ]);
  return json(200, { spaces: (rows.results ?? []).map((r) => spaceOut(r, counts)) });
}

/** Creates a space, or returns null when the requested id is taken. */
export async function createSpace(
  env: Env,
  actor: Actor,
  { name, id: requestedId, description, icon }: { name: string; id?: string; description?: string | null; icon?: string | null },
) {
  const id = await allocateSpaceId(env.DB, requestedId, name);
  if (!id) return null;

  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO spaces (id, name, description, icon, is_default, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, 0, ?5, ?5)",
  )
    .bind(id, name, description ?? null, icon ?? null, now)
    .run();

  await audit(env.DB, actor, "space.create", "space", id, 'Created space "' + name + '"', { space_id: id, name });
  return spaceOut(await requireSpaceRow(env.DB, id), await getSpaceCounts(env.DB));
}

export async function handleSpaceCreate(request: Request, env: Env, actor: Actor): Promise<Response> {
  const parsed = await readJsonBody(request, spaceCreateBody);
  if (!parsed.ok) return parsed.response;
  const space = await createSpace(env, actor, parsed.value);
  return space ? json(201, { space }) : errorResponse(409, "space_exists", "a space with that id already exists");
}

export async function handleSpacePatch(request: Request, env: Env, actor: Actor, spaceId: string): Promise<Response> {
  const existing = await requireSpaceRow(env.DB, spaceId);
  const parsed = await readJsonBody(request, spacePatchBody);
  if (!parsed.ok) return parsed.response;
  const patch = parsed.value;
  const now = Date.now();
  const flag = (v: unknown) => (v === undefined ? 0 : 1);

  await env.DB.prepare(
    "UPDATE spaces SET name = CASE WHEN ?2 = 1 THEN ?3 ELSE name END, " +
      "description = CASE WHEN ?4 = 1 THEN ?5 ELSE description END, " +
      "icon = CASE WHEN ?6 = 1 THEN ?7 ELSE icon END, " +
      "updated_at = ?8 WHERE id = ?1",
  )
    .bind(
      existing.id,
      flag(patch.name),
      patch.name ?? null,
      flag(patch.description),
      patch.description ?? null,
      flag(patch.icon),
      patch.icon ?? null,
      now,
    )
    .run();

  await audit(env.DB, actor, "space.update", "space", existing.id, 'Updated space "' + (patch.name ?? existing.name) + '"', patch);
  const updated = await requireSpaceRow(env.DB, existing.id);
  const counts = await getSpaceCounts(env.DB);
  return json(200, { space: spaceOut(updated, counts) });
}

export async function handleSpaceDelete(url: URL, env: Env, actor: Actor, spaceId: string): Promise<Response> {
  const existing = await requireSpaceRow(env.DB, spaceId);
  if (existing.is_default === 1 || existing.id === DEFAULT_SPACE_ID) {
    return errorResponse(400, "cannot_delete_default_space", "the default space cannot be deleted");
  }

  const [listCnt, plannerCnt, trackerCnt, pollCnt, householdCnt] = await Promise.all([
    env.DB.prepare("SELECT COUNT(*) AS cnt FROM lists WHERE space_id = ?1").bind(spaceId).first<{ cnt: number }>(),
    env.DB.prepare("SELECT COUNT(*) AS cnt FROM planners WHERE space_id = ?1").bind(spaceId).first<{ cnt: number }>(),
    env.DB.prepare("SELECT COUNT(*) AS cnt FROM trackers WHERE space_id = ?1").bind(spaceId).first<{ cnt: number }>(),
    env.DB.prepare("SELECT COUNT(*) AS cnt FROM polls WHERE space_id = ?1").bind(spaceId).first<{ cnt: number }>(),
    env.DB.prepare(
      "SELECT (SELECT COUNT(*) FROM meal_plans WHERE space_id = ?1) + (SELECT COUNT(*) FROM meal_requests WHERE space_id = ?1) + (SELECT COUNT(*) FROM meal_favourites WHERE space_id = ?1) + " +
        "(SELECT COUNT(*) FROM availability_blocks WHERE space_id = ?1) + (SELECT COUNT(*) FROM household_requests WHERE space_id = ?1) AS cnt",
    )
      .bind(spaceId)
      .first<{ cnt: number }>(),
  ]);
  const lists = Number(listCnt?.cnt ?? 0);
  const planners = Number(plannerCnt?.cnt ?? 0);
  const trackers = Number(trackerCnt?.cnt ?? 0);
  const polls = Number(pollCnt?.cnt ?? 0);
  const household = Number(householdCnt?.cnt ?? 0);
  const force = url.searchParams.get("force") === "true";

  if (!force && (lists > 0 || planners > 0 || trackers > 0 || polls > 0 || household > 0)) {
    return errorResponse(
      409,
      "space_not_empty",
      "space still contains lists, planners, trackers, polls, meals, or requests; pass ?force=true to delete everything inside it",
      {},
      { list_count: lists, planner_count: planners, tracker_count: trackers, poll_count: polls, household_count: household },
    );
  }

  await env.DB.batch([
    env.DB.prepare(
      "DELETE FROM item_comments WHERE entity_type = 'list_item' AND entity_id IN (SELECT i.id FROM list_items i INNER JOIN lists l ON l.id = i.list_id WHERE l.space_id = ?1)",
    ).bind(spaceId),
    env.DB.prepare(
      "DELETE FROM item_comments WHERE entity_type = 'planner' AND entity_id IN (SELECT id FROM planners WHERE space_id = ?1)",
    ).bind(spaceId),
    env.DB.prepare("DELETE FROM list_items WHERE list_id IN (SELECT id FROM lists WHERE space_id = ?1)").bind(spaceId),
    env.DB.prepare("DELETE FROM lists WHERE space_id = ?1").bind(spaceId),
    env.DB.prepare("DELETE FROM planners WHERE space_id = ?1").bind(spaceId),
    env.DB.prepare("DELETE FROM tracker_entries WHERE tracker_id IN (SELECT id FROM trackers WHERE space_id = ?1)").bind(spaceId),
    env.DB.prepare("DELETE FROM trackers WHERE space_id = ?1").bind(spaceId),
    env.DB.prepare("DELETE FROM poll_votes WHERE poll_id IN (SELECT id FROM polls WHERE space_id = ?1)").bind(spaceId),
    env.DB.prepare("DELETE FROM poll_options WHERE poll_id IN (SELECT id FROM polls WHERE space_id = ?1)").bind(spaceId),
    env.DB.prepare("DELETE FROM polls WHERE space_id = ?1").bind(spaceId),
    env.DB.prepare("DELETE FROM meal_plans WHERE space_id = ?1").bind(spaceId),
    env.DB.prepare("DELETE FROM meal_requests WHERE space_id = ?1").bind(spaceId),
    env.DB.prepare("DELETE FROM meal_favourites WHERE space_id = ?1").bind(spaceId),
    env.DB.prepare("DELETE FROM availability_blocks WHERE space_id = ?1").bind(spaceId),
    env.DB.prepare("DELETE FROM household_requests WHERE space_id = ?1").bind(spaceId),
    env.DB.prepare("DELETE FROM space_snapshots WHERE space_id = ?1").bind(spaceId),
    env.DB.prepare("DELETE FROM space_members WHERE space_id = ?1").bind(spaceId),
    env.DB.prepare("DELETE FROM spaces WHERE id = ?1").bind(spaceId),
  ]);

  await audit(env.DB, actor, "space.delete", "space", spaceId, 'Deleted space "' + existing.name + '"', {
    force,
    deleted_lists: lists,
    deleted_planners: planners,
    deleted_trackers: trackers,
  });
  return json(200, { deleted: true, id: spaceId });
}

export async function handleSpaceMembersList(env: Env, spaceId: string): Promise<Response> {
  await requireSpaceRow(env.DB, spaceId);
  const [smRows, memberRows] = await Promise.all([
    env.DB.prepare("SELECT * FROM space_members WHERE space_id = ?1 ORDER BY added_at ASC, member_id ASC")
      .bind(spaceId)
      .all<SpaceMemberRow>(),
    env.DB.prepare("SELECT id, display_name, role, revoked_at FROM members").all<Pick<MemberRow, "id" | "display_name" | "role" | "revoked_at">>(),
  ]);
  const byId = new Map((memberRows.results ?? []).map((m) => [m.id, m]));
  const members = (smRows.results ?? []).map((r) => {
    const m = byId.get(r.member_id);
    const defaultName = r.member_id === "peer_a" ? "Peer A" : r.member_id === "peer_b" ? "Peer B" : r.member_id;
    return {
      space_id: r.space_id,
      member_id: r.member_id,
      display_name: m?.display_name ?? defaultName,
      member_role: m?.role ?? "member",
      revoked: m !== undefined && m.revoked_at !== null,
      role: r.role,
      added_at: iso(r.added_at),
    };
  });
  return json(200, { space_id: spaceId, members });
}

export async function handleSpaceMemberPut(
  request: Request,
  env: Env,
  actor: Actor,
  spaceId: string,
  memberId: string,
): Promise<Response> {
  const space = await requireSpaceRow(env.DB, spaceId);
  const parsed = await readJsonBody(request, spaceMemberPutBody);
  if (!parsed.ok) return parsed.response;

  const memberRow = await env.DB.prepare("SELECT id, display_name, role, revoked_at FROM members WHERE id = ?1")
    .bind(memberId)
    .first<Pick<MemberRow, "id" | "display_name" | "role" | "revoked_at">>();
  const isEnvPeer = isLegacyPeer(memberId) && botApiConfigured(env);
  if (!memberRow && !isEnvPeer) {
    return errorResponse(404, "not_found", "member not found");
  }

  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO space_members (space_id, member_id, role, added_at) VALUES (?1, ?2, ?3, ?4) " +
      "ON CONFLICT (space_id, member_id) DO UPDATE SET role = excluded.role",
  )
    .bind(spaceId, memberId, parsed.value.role, now)
    .run();

  const displayName = memberRow?.display_name ?? (memberId === "peer_a" ? "Peer A" : "Peer B");
  await audit(
    env.DB,
    actor,
    "space.member.set",
    "space",
    spaceId,
    "Set " + displayName + " (" + memberId + ") to '" + parsed.value.role + "' in " + space.name,
    { space_id: spaceId, member_id: memberId, role: parsed.value.role },
  );

  return json(200, {
    membership: {
      space_id: spaceId,
      member_id: memberId,
      display_name: displayName,
      role: parsed.value.role,
      added_at: iso(now),
    },
  });
}

export async function handleSpaceMemberDelete(
  env: Env,
  actor: Actor,
  spaceId: string,
  memberId: string,
): Promise<Response> {
  const space = await requireSpaceRow(env.DB, spaceId);
  const res = await env.DB.prepare("DELETE FROM space_members WHERE space_id = ?1 AND member_id = ?2")
    .bind(spaceId, memberId)
    .run();
  if (res.meta.changes === 0) {
    return errorResponse(404, "not_found", "space membership not found");
  }
  await audit(
    env.DB,
    actor,
    "space.member.remove",
    "space",
    spaceId,
    "Removed " + memberId + " from " + space.name,
    { space_id: spaceId, member_id: memberId },
  );
  return json(200, { deleted: true, space_id: spaceId, member_id: memberId });
}

// ---- Bot handler (GET /api/bot/spaces) --------------------------------------

export async function handleBotSpacesList(env: Env, member: AuthenticatedMember): Promise<Response> {
  const [roles, rows, counts] = await Promise.all([
    getMemberSpaceRoles(env.DB, member),
    env.DB.prepare("SELECT * FROM spaces ORDER BY is_default DESC, created_at ASC, id ASC LIMIT 200").all<SpaceRow>(),
    getSpaceCounts(env.DB),
  ]);
  const spaces = (rows.results ?? [])
    .filter((r) => roles.has(r.id))
    .map((r) => spaceOut(r, counts, roles.get(r.id)));
  return json(200, { spaces });
}
