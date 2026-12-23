// Conflict detection, Day/Eve availability, "Find a time", and the week overview.
import { listRoomMembers, type AuthenticatedMember } from "./auth";
import {
  addDays,
  BLOCK_KIND_LABELS,
  isTimeZone,
  localDate,
  roomTimeZone,
  spaceIdsJson,
  visibilityFor,
  visibleSpaces,
  zonedTime,
  type BlockKind,
  type VisibilityOf,
} from "./household";
import { listMeals } from "./meals";
import { countOpenRequests, listRequests } from "./coordination";
import { isoDate, memberIdSchema } from "./schemas";
import { requireScope, type Scope } from "./scopes";
import type { Actor, SpaceFilter } from "./store";
import { errorResponse, iso, json, methodNotAllowed } from "./util";

/** A plan without an end time is treated as lasting one hour. */
const DEFAULT_DURATION_MS = 3_600_000;
/** Inside a trip, something this long (a hotel stay) is a container, not a double-booking. */
const CONTAINER_MS = 12 * 3_600_000;
const MAX_EVENTS = 2000;

export interface CalendarEvent {
  source: "planner" | "block";
  id: string;
  space_id: string;
  title: string;
  /** Member id, "both", or null when nobody owns it yet. Nested plans inherit the trip's owner. */
  owner: string | null;
  status: string | null;
  kind: BlockKind | null;
  parent_id: string | null;
  starts_at: string;
  ends_at: string | null;
  start: number;
  end: number;
}

export interface Conflict {
  /** double_booked: same owner twice. possible: at least one side has no owner yet. */
  certainty: "double_booked" | "possible";
  a: CalendarEvent;
  b: CalendarEvent;
}

type EventRow = Omit<CalendarEvent, "start" | "end">;

function toEvent(r: EventRow): CalendarEvent {
  const start = Date.parse(r.starts_at);
  const end = r.ends_at ? Date.parse(r.ends_at) : NaN;
  return { ...r, owner: r.owner === "tbd" ? null : r.owner, start, end: end > start ? end : start + DEFAULT_DURATION_MS };
}

/** Loads timed, non-cancelled plans and availability blocks that overlap [from, to). */
export async function loadEvents(db: D1Database, filter: SpaceFilter, from: number, to: number): Promise<CalendarEvent[]> {
  const spaces = spaceIdsJson(filter);
  const f = Math.floor(from / 1000);
  const t = Math.ceil(to / 1000);
  const [plans, blocks] = await Promise.all([
    db
      .prepare(
        "SELECT 'planner' AS source, p.id, p.space_id, p.title, COALESCE(p.owner, trip.owner) AS owner, p.status, NULL AS kind, p.parent_id, p.starts_at, p.ends_at " +
          "FROM planners p LEFT JOIN planners trip ON trip.id = p.parent_id " +
          "WHERE p.status != 'cancelled' AND p.starts_at IS NOT NULL AND (?1 IS NULL OR p.space_id IN (SELECT value FROM json_each(?1))) " +
          "AND unixepoch(p.starts_at) < ?3 AND MAX(unixepoch(p.starts_at) + 3600, unixepoch(COALESCE(p.ends_at, p.starts_at))) > ?2 " +
          "ORDER BY unixepoch(p.starts_at) ASC LIMIT ?4",
      )
      .bind(spaces, f, t, MAX_EVENTS)
      .all<EventRow>(),
    db
      .prepare(
        "SELECT 'block' AS source, id, space_id, label AS title, member_id AS owner, NULL AS status, kind, NULL AS parent_id, starts_at, ends_at " +
          "FROM availability_blocks WHERE (?1 IS NULL OR space_id IN (SELECT value FROM json_each(?1))) " +
          "AND unixepoch(starts_at) < ?3 AND unixepoch(ends_at) > ?2 ORDER BY unixepoch(starts_at) ASC LIMIT ?4",
      )
      .bind(spaces, f, t, MAX_EVENTS)
      .all<EventRow>(),
  ]);
  return [...(plans.results ?? []), ...(blocks.results ?? [])].map(toEvent).filter((e) => e.start < to && e.end > from);
}

function sameTrip(a: CalendarEvent, b: CalendarEvent): boolean {
  if (a.parent_id === b.id || b.parent_id === a.id) return true;
  return a.parent_id !== null && a.parent_id === b.parent_id && Math.max(a.end - a.start, b.end - b.start) >= CONTAINER_MS;
}

function classify(a: CalendarEvent, b: CalendarEvent): Conflict["certainty"] | null {
  if (a.source === "block" && b.source === "block") return null;
  if (a.owner === "both" || b.owner === "both") return null;
  if (sameTrip(a, b)) return null;
  if (a.owner !== null && a.owner === b.owner) return "double_booked";
  // Different people can be in different places. A block belongs to one person, so an unowned plan does not clash with it.
  if ((a.owner !== null && b.owner !== null) || a.source === "block" || b.source === "block") return null;
  return "possible";
}

/**
 * Finds clashes: overlapping entries that belong to the same person, or where an owner is still missing.
 * Joint ("both") plans and plans nested in the same trip are not clashes. Cancelled plans are never loaded.
 */
export function findConflicts(events: CalendarEvent[]): Conflict[] {
  const sorted = [...events].sort((x, y) => x.start - y.start || x.id.localeCompare(y.id));
  const out: Conflict[] = [];
  sorted.forEach((a, i) => {
    for (let j = i + 1; j < sorted.length; j++) {
      const b = sorted[j];
      if (!b || b.start >= a.end) break;
      const certainty = classify(a, b);
      if (certainty) out.push({ certainty, a, b });
    }
  });
  // When a whole trip clashes with something, report that once instead of again for every plan inside the trip.
  const pairs = new Set(out.flatMap(({ a, b }) => [a.id + b.id, b.id + a.id]));
  return out.filter(({ a, b }) => !(a.parent_id && pairs.has(a.parent_id + b.id)) && !(b.parent_id && pairs.has(b.parent_id + a.id)));
}

/** An entry as the viewer may see it, or null when its owner shares nothing. Joint and unowned plans are never masked. */
export function eventOut(e: CalendarEvent, visibility: VisibilityOf) {
  const level = e.owner === null || e.owner === "both" ? "full" : visibility(e.owner);
  if (level === "none") return null;
  const masked = level === "free_busy";
  return {
    source: e.source,
    id: masked ? null : e.id,
    title: masked ? (e.kind ? BLOCK_KIND_LABELS[e.kind] : "Busy") : e.title,
    owner: e.owner,
    kind: e.kind,
    status: e.status,
    parent_id: masked ? null : e.parent_id,
    space_id: e.space_id,
    starts_at: e.starts_at,
    ends_at: e.ends_at,
    masked,
  };
}
export type EventOut = NonNullable<ReturnType<typeof eventOut>>;

function conflictsOut(conflicts: Conflict[], visibility: VisibilityOf) {
  return conflicts.flatMap((c) => {
    const a = eventOut(c.a, visibility);
    const b = eventOut(c.b, visibility);
    return a && b ? [{ certainty: c.certainty, a, b }] : [];
  });
}

interface PlannerLike {
  id: string;
  status: string;
  starts_at: string | null;
  ends_at: string | null;
}

/** Adds conflicts[] (what each plan clashes with, across every space the viewer can read) to planner responses. */
export async function withConflicts<T extends PlannerLike>(env: Env, planners: T[], viewer?: AuthenticatedMember) {
  const timed = planners.filter((p) => p.status !== "cancelled" && p.starts_at !== null);
  const byId = new Map<string, (EventOut & { certainty: Conflict["certainty"] })[]>();
  if (timed.length > 0) {
    let from = Infinity;
    let to = -Infinity;
    for (const p of timed) {
      const start = Date.parse(p.starts_at as string);
      from = Math.min(from, start);
      to = Math.max(to, start + DEFAULT_DURATION_MS, p.ends_at ? Date.parse(p.ends_at) : start);
    }
    const [filter, visibility] = await Promise.all([visibleSpaces(env.DB, viewer), visibilityFor(env.DB, viewer)]);
    for (const c of findConflicts(await loadEvents(env.DB, filter, from, to))) {
      for (const [self, other] of [[c.a, c.b], [c.b, c.a]] as const) {
        const o = eventOut(other, visibility);
        if (o) byId.set(self.id, [...(byId.get(self.id) ?? []), { ...o, certainty: c.certainty }]);
      }
    }
  }
  return planners.map((p) => ({ ...p, conflicts: byId.get(p.id) ?? [] }));
}

// ---- Day / Eve availability -------------------------------------------------

export const DAY_PARTS = { day: { from: 8, to: 17 }, eve: { from: 17, to: 22 } } as const;
type DayPart = keyof typeof DAY_PARTS;
const PARTS = Object.keys(DAY_PARTS) as DayPart[];
type SlotStatus = "busy" | "free" | "not_listed" | "joint";

interface RangeQuery {
  from: string;
  days: number;
  tz: string;
  memberIds: string[] | null;
}

function parseRange(url: URL, env: Env): { ok: true; value: RangeQuery } | { ok: false; response: Response } {
  const fail = (message: string) => ({ ok: false as const, response: errorResponse(400, "invalid_request", message) });
  const q = url.searchParams;
  for (const k of q.keys()) if (!["from", "days", "tz", "members"].includes(k)) return fail("unknown query parameter");
  const tz = q.get("tz") ?? roomTimeZone(env);
  if (!isTimeZone(tz)) return fail("tz must be an IANA time zone, for example Europe/Paris");
  const from = q.get("from") ?? localDate(Date.now(), tz);
  if (!isoDate.safeParse(from).success) return fail("from must be YYYY-MM-DD");
  const days = q.get("days") ?? "7";
  if (!/^\d{1,2}$/.test(days) || Number(days) < 1 || Number(days) > 31) return fail("days must be 1-31");
  const raw = q.get("members");
  const memberIds = raw ? [...new Set(raw.split(","))] : null;
  if (memberIds?.some((id) => !memberIdSchema.safeParse(id).success)) return fail("members must be a comma-separated list of member ids");
  return { ok: true, value: { from, days: Number(days), tz, memberIds } };
}

/** Builds availability for a date range, or null when a requested member does not exist. */
async function buildAvailability(env: Env, viewer: AuthenticatedMember | undefined, q: RangeQuery) {
  const db = env.DB;
  const rangeStart = zonedTime(q.from, 0, q.tz);
  const rangeEnd = zonedTime(addDays(q.from, q.days), 0, q.tz);
  const [filter, visibility, room] = await Promise.all([visibleSpaces(db, viewer), visibilityFor(db, viewer), listRoomMembers(env)]);
  const events = await loadEvents(db, filter, rangeStart, rangeEnd);

  const listed = new Set(events.map((e) => e.owner));
  // By default show members who take part in planning. Messaging-only bots (home automation, finance) get no row.
  const members = q.memberIds
    ? room.filter((m) => q.memberIds?.includes(m.id))
    : room.filter((m) => listed.has(m.id) || m.scopes.some((s) => s === "planners:read" || s === "planners:write"));
  if (q.memberIds && members.length !== q.memberIds.length) return null;

  const now = Date.now();
  const freeSlots: { date: string; part: DayPart; starts_at: string | null; ends_at: string | null; confirmed: boolean; not_listed: string[]; unowned: string[] }[] = [];
  const days = Array.from({ length: q.days }, (_, i) => {
    const date = addDays(q.from, i);
    const dayStart = zonedTime(date, 0, q.tz);
    const dayEnd = zonedTime(addDays(date, 1), 0, q.tz);
    const today = events.filter((e) => e.start < dayEnd && e.end > dayStart);
    const windows = PARTS.map((part) => ({ part, start: zonedTime(date, DAY_PARTS[part].from, q.tz), end: zonedTime(date, DAY_PARTS[part].to, q.tz) }));
    const show = (list: CalendarEvent[]) => list.flatMap((e) => eventOut(e, visibility) ?? []);

    const cells = members.map((m) => {
      const mine = today.filter((e) => e.owner === m.id || e.owner === "both");
      const slot = (start: number, end: number): { status: SlotStatus; items: EventOut[] } => {
        const hits = mine.filter((e) => e.start < end && e.end > start);
        const status = hits.some((e) => e.owner === "both")
          ? "joint"
          : visibility(m.id) === "none" || (hits.length === 0 && !listed.has(m.id))
            ? "not_listed"
            : hits.length > 0
              ? "busy"
              : "free";
        return { status, items: show(hits) };
      };
      const [day, eve] = windows.map((w) => slot(w.start, w.end)) as [ReturnType<typeof slot>, ReturnType<typeof slot>];
      // Entries only outside 8 AM - 10 PM would otherwise disappear from the view.
      const other = show(mine.filter((e) => !windows.some((w) => e.start < w.end && e.end > w.start)));
      return { member_id: m.id, day, eve, other };
    });

    for (const w of windows) {
      const states = cells.map((c) => ({ id: c.member_id, status: c[w.part].status }));
      if (w.end <= now || states.length === 0 || states.some((s) => s.status === "busy" || s.status === "joint")) continue;
      const notListed = states.filter((s) => s.status === "not_listed").map((s) => s.id);
      freeSlots.push({
        date,
        part: w.part,
        starts_at: iso(w.start),
        ends_at: iso(w.end),
        confirmed: notListed.length === 0,
        not_listed: notListed,
        unowned: today.filter((e) => e.owner === null && e.start < w.end && e.end > w.start).map((e) => e.title),
      });
    }
    return { date, members: cells, unowned: show(today.filter((e) => e.owner === null)) };
  });

  return {
    events,
    visibility,
    filter,
    rangeEnd,
    out: {
      from: q.from,
      day_count: q.days,
      timezone: q.tz,
      day_parts: DAY_PARTS,
      members: members.map((m) => ({ id: m.id, display_name: m.display_name })),
      days,
      free_slots: freeSlots,
      conflicts: conflictsOut(findConflicts(events), visibility),
    },
  };
}

/** Handles GET /availability and GET /week under prefix. Returns null for other paths. */
export async function handleCalendar(
  request: Request,
  env: Env,
  _actor: Actor,
  prefix: string,
  url: URL,
  scopes?: readonly Scope[],
  member?: AuthenticatedMember,
): Promise<Response | null> {
  const path = url.pathname.replace(/\/+$/, "");
  const week = path === prefix + "/week";
  if (!week && path !== prefix + "/availability") return null;
  if (request.method.toUpperCase() !== "GET") return methodNotAllowed("GET");
  const denied = requireScope(scopes, "planners:read");
  if (denied) return denied;
  const q = parseRange(url, env);
  if (!q.ok) return q.response;
  const a = await buildAvailability(env, member, q.value);
  if (!a) return errorResponse(400, "invalid_request", "members contains an unknown member id");
  if (!week) return json(200, a.out);

  const now = Date.now();
  const ids = new Set(a.events.map((e) => e.id));
  // Plans inside a trip are counted with the trip, unless the trip itself has no dates in this range.
  const upcoming = a.events.filter((e) => e.source === "planner" && e.end > now && !(e.parent_id && ids.has(e.parent_id)));
  const children = new Map<string, CalendarEvent[]>();
  for (const e of a.events) if (e.parent_id) children.set(e.parent_id, [...(children.get(e.parent_id) ?? []), e]);
  const trips = a.events.flatMap((e) => {
    const inside = children.get(e.id);
    const trip = inside ? eventOut(e, a.visibility) : null;
    return trip && inside ? [{ ...trip, plans: inside.flatMap((c) => eventOut(c, a.visibility) ?? []) }] : [];
  });
  const [openCount, openRequests, meals] = await Promise.all([
    countOpenRequests(env.DB, a.filter),
    listRequests(env.DB, a.filter, "open", null, 20),
    listMeals(env.DB, a.filter, q.value.from, addDays(q.value.from, q.value.days - 1)),
  ]);
  return json(200, {
    ...a.out,
    counters: {
      upcoming: upcoming.filter((e) => eventOut(e, a.visibility) !== null).length,
      trips: trips.length,
      clashes: a.out.conflicts.length,
      open_requests: openCount,
    },
    trips,
    open_requests: openRequests,
    meals,
  });
}
