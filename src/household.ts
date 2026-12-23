// Shared helpers for household features: who can own things, what a viewer may see, time zones, and pushes.
import { listRoomMembers, type AuthenticatedMember } from "./auth";
import { OWNER_KEYWORDS, type BLOCK_KINDS } from "./schemas";
import { hasScope, requireScope, type Scope } from "./scopes";
import { getMemberSpaceRole, getMemberSpaceRoles, requireSpaceRole, type SpaceRole } from "./spaces";
import { InvalidInputError, type SpaceFilter } from "./store";
import { pushWebhook, resolveWebhookFor } from "./webhook";
import type { CalendarVisibility } from "./sharing-rules";

/** JSON array of the space ids a query may read, or null for "all spaces" (signed-in humans). */
export function spaceIdsJson(filter: SpaceFilter): string | null {
  if (filter.spaceId) return JSON.stringify([filter.spaceId]);
  return filter.allowedSpaceIds ? JSON.stringify(filter.allowedSpaceIds) : null;
}

/** Every space the caller can read: all of them for humans, membership-based for bots. */
export async function visibleSpaces(db: D1Database, member: AuthenticatedMember | undefined): Promise<SpaceFilter> {
  return member ? { allowedSpaceIds: [...(await getMemberSpaceRoles(db, member)).keys()] } : {};
}

/** The token-scope check followed by the space-role check that every resource route applies. */
export async function requireAccess(
  db: D1Database,
  scopes: readonly Scope[] | undefined,
  member: AuthenticatedMember | undefined,
  scope: Scope,
  spaceId: string,
  role: SpaceRole,
): Promise<Response | null> {
  return requireScope(scopes, scope) ?? (await requireSpaceRole(db, member, spaceId, role));
}

/** Rejects ids that are not in the room. An unchanged value stays valid after its member is revoked. */
export async function assertMember(env: Env, field: string, id: string | null | undefined, current?: string | null): Promise<void> {
  if (id === null || id === undefined || id === current) return;
  if (!(await listRoomMembers(env)).some((m) => m.id === id)) {
    throw new InvalidInputError(field + " must be the id of a member in this room");
  }
}

/** Same as assertMember, also accepting the "both" and "tbd" owner keywords. */
export async function assertOwner(env: Env, field: string, owner: string | null | undefined, current?: string | null): Promise<void> {
  if (owner && (OWNER_KEYWORDS as readonly string[]).includes(owner)) return;
  await assertMember(env, field, owner, current);
}

// ---- Sharing rules ----------------------------------------------------------

export type BlockKind = (typeof BLOCK_KINDS)[number];
/** What others see of a block under free_busy: the shape of the day, not the details. */
export const BLOCK_KIND_LABELS: Record<BlockKind, string> = {
  unavailable: "Unavailable",
  in_office: "In office",
  away: "Away",
  busy: "Busy",
};

export type VisibilityOf = (ownerId: string) => CalendarVisibility;

/**
 * How much of each member's calendar the viewer may see. Humans see everything, as in every other UI tab.
 * Bots see their own entries in full and other members' entries as their sharing rule allows (default free_busy).
 */
export async function visibilityFor(db: D1Database, viewer: AuthenticatedMember | undefined): Promise<VisibilityOf> {
  if (!viewer) return () => "full";
  const rows = await db.prepare("SELECT member_id, calendar_visibility FROM sharing_rules").all<{ member_id: string; calendar_visibility: CalendarVisibility }>();
  const rules = new Map((rows.results ?? []).map((r) => [r.member_id, r.calendar_visibility]));
  return (ownerId) => (ownerId === viewer.id ? "full" : (rules.get(ownerId) ?? "free_busy"));
}

// ---- Time zones -------------------------------------------------------------

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(tz, f);
  }
  return f;
}

export function isTimeZone(tz: string): boolean {
  if (!/^[A-Za-z0-9_+/-]{1,64}$/.test(tz)) return false;
  try {
    formatterFor(tz);
    return true;
  } catch {
    return false;
  }
}

/** The room's time zone (ROOM_TIMEZONE), used when a caller does not pass one. */
export function roomTimeZone(env: Env): string {
  const tz = (env.ROOM_TIMEZONE ?? "").trim();
  return tz !== "" && isTimeZone(tz) ? tz : "UTC";
}

/** Wall-clock time in tz at the given instant, encoded as if it were UTC. */
function wallClock(ms: number, tz: string): number {
  const p: Record<string, number> = {};
  for (const part of formatterFor(tz).formatToParts(ms)) p[part.type] = Number(part.value);
  return Date.UTC(p.year ?? 0, (p.month ?? 1) - 1, p.day ?? 1, p.hour ?? 0, p.minute ?? 0, p.second ?? 0);
}

/** The instant when it is hour:00 on date (YYYY-MM-DD) in tz, across daylight-saving changes. */
export function zonedTime(date: string, hour: number, tz: string): number {
  const wall = Date.parse(date + "T00:00:00Z") + hour * 3_600_000;
  const guess = wall - (wallClock(wall, tz) - wall);
  return wall - (wallClock(guess, tz) - guess);
}

export function localDate(ms: number, tz: string): string {
  return new Date(wallClock(ms, tz)).toISOString().slice(0, 10);
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(date + "T00:00:00Z") + days * 86_400_000).toISOString().slice(0, 10);
}

// ---- Webhook pushes ---------------------------------------------------------

/** Members who can read planners in a space, i.e. everyone who can see and answer a request there. */
export async function plannerReaders(env: Env, spaceId: string): Promise<AuthenticatedMember[]> {
  const members = (await listRoomMembers(env)).filter((m) => hasScope(m.scopes, "planners:read"));
  const roles = await Promise.all(members.map((m) => getMemberSpaceRole(env.DB, m, spaceId)));
  return members.filter((_, i) => roles[i] !== null);
}

/** Best-effort push of a non-message event. Returns the members whose webhook accepted it. */
export async function notifyMembers(env: Env, memberIds: string[], eventId: string, body: unknown, timeoutMs: number): Promise<string[]> {
  const results = await Promise.all(
    memberIds.map(async (id) => {
      const target = await resolveWebhookFor(env, id);
      return target !== null && (await pushWebhook(target, eventId, body, timeoutMs)).delivered;
    }),
  );
  return memberIds.filter((_, i) => results[i]);
}
