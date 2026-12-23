// Meal planning: this week's meals, meal requests, favourite dishes, and sending ingredients to a shopping list.
import type { AuthenticatedMember } from "./auth";
import { addDays, assertMember, assertOwner, localDate, requireAccess, roomTimeZone, spaceIdsJson } from "./household";
import {
  favouriteCreateBody,
  favouritePatchBody,
  isoDate,
  mealCreateBody,
  mealPatchBody,
  mealRequestCreateBody,
  mealRequestPatchBody,
  mealScheduleBody,
  mealToListBody,
  weekToListBody,
} from "./schemas";
import { requireScope, type Scope } from "./scopes";
import { checkCreateInSpace, readJsonBody, resolveCollectionFilter } from "./space";
import { getMemberSpaceRole } from "./spaces";
import { addItemStmts, audit, bumpListStmt, createList, InvalidInputError, NotFoundError, type Actor, type SpaceFilter } from "./store";
import { errorResponse, iso, json, methodNotAllowed, UUID_RE } from "./util";

type MealTable = "meal_plans" | "meal_requests" | "meal_favourites";
const NOT_FOUND: Record<MealTable, string> = {
  meal_plans: "meal not found",
  meal_requests: "meal request not found",
  meal_favourites: "favourite not found",
};
const MAX_LIST_ITEMS = 5000;
const MAX_INGREDIENTS_PER_SEND = 300;

interface BaseRow {
  id: string;
  space_id: string;
  title: string;
  notes: string | null;
  created_by: string;
  updated_by: string;
  created_at: number;
  updated_at: number;
}
interface MealRow extends BaseRow {
  date: string;
  slot: string;
  ingredients: string;
  favourite_id: string | null;
  request_id: string | null;
  assigned_to: string | null;
}
interface RequestRow extends BaseRow {
  requested_by: string;
  status: "open" | "scheduled" | "dismissed";
}
interface FavouriteRow extends BaseRow {
  ingredients: string;
  tags: string;
  last_made_at: string | null;
  last_made?: string | null;
}

const stamps = (r: BaseRow) => ({ created_at: iso(r.created_at), updated_at: iso(r.updated_at) });
const strings = (raw: string) => JSON.parse(raw) as string[];
const mealOut = (r: MealRow) => ({ ...r, ingredients: strings(r.ingredients), ...stamps(r) });
const requestOut = (r: RequestRow) => ({ ...r, ...stamps(r) });
const favouriteOut = ({ last_made, ...r }: FavouriteRow) => ({ ...r, ingredients: strings(r.ingredients), tags: strings(r.tags), last_made_at: last_made ?? r.last_made_at, ...stamps(r) });

const SPACE_CLAUSE = "(?1 IS NULL OR space_id IN (SELECT value FROM json_each(?1)))";
const SLOT_ORDER = "CASE slot WHEN 'breakfast' THEN 0 WHEN 'lunch' THEN 1 WHEN 'dinner' THEN 2 ELSE 3 END";
/** Latest of the recorded date and the last day this dish was on the plan (?2 = today). */
const FAVOURITE_COLUMNS =
  "f.*, NULLIF(MAX(COALESCE(f.last_made_at, ''), COALESCE((SELECT MAX(m.date) FROM meal_plans m WHERE m.favourite_id = f.id AND m.date <= ?2), '')), '') AS last_made";

/** Meals from one date to another, inclusive. */
export async function listMeals(db: D1Database, filter: SpaceFilter, from: string, to: string) {
  const rows = await db
    .prepare("SELECT * FROM meal_plans WHERE " + SPACE_CLAUSE + " AND date >= ?2 AND date <= ?3 ORDER BY date ASC, " + SLOT_ORDER + ", created_at ASC LIMIT 1000")
    .bind(spaceIdsJson(filter), from, to)
    .all<MealRow>();
  return (rows.results ?? []).map(mealOut);
}

async function requireRow<T extends BaseRow>(db: D1Database, table: MealTable, id: string): Promise<T> {
  // table is one of three compile-time constants, never request input.
  const row = await db.prepare("SELECT * FROM " + table + " WHERE id = ?1").bind(id).first<T>();
  if (!row) throw new NotFoundError(NOT_FOUND[table]);
  return row;
}

async function getFavourite(db: D1Database, id: string, today: string) {
  const row = await db.prepare("SELECT " + FAVOURITE_COLUMNS + " FROM meal_favourites f WHERE f.id = ?1").bind(id, today).first<FavouriteRow>();
  if (!row) throw new NotFoundError(NOT_FOUND.meal_favourites);
  return favouriteOut(row);
}

/** Updates the given columns. Column names come from the Zod schemas' fixed keys, values are always bound. */
async function updateRow(db: D1Database, table: MealTable, id: string, actor: Actor, patch: Record<string, unknown>): Promise<void> {
  const keys = Object.keys(patch).filter((k) => patch[k] !== undefined);
  const values = keys.map((k) => (Array.isArray(patch[k]) ? JSON.stringify(patch[k]) : patch[k]));
  await db
    .prepare("UPDATE " + table + " SET " + keys.map((k, i) => k + " = ?" + (i + 4)).join(", ") + ", updated_by = ?2, updated_at = ?3 WHERE id = ?1")
    .bind(id, actor.id, Date.now(), ...values)
    .run();
}

interface MealInput {
  date: string;
  slot: string;
  title: string;
  notes?: string | null;
  ingredients?: string[];
  assigned_to?: string | null;
}

async function insertMeal(db: D1Database, actor: Actor, spaceId: string, m: MealInput, link: { favourite_id?: string; request_id?: string } = {}) {
  const id = crypto.randomUUID();
  await db
    .prepare(
      "INSERT INTO meal_plans (id, space_id, date, slot, title, notes, ingredients, favourite_id, request_id, assigned_to, created_by, updated_by, created_at, updated_at) " +
        "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11, ?12, ?12)",
    )
    .bind(id, spaceId, m.date, m.slot, m.title, m.notes ?? null, JSON.stringify(m.ingredients ?? []), link.favourite_id ?? null, link.request_id ?? null, m.assigned_to ?? null, actor.id, Date.now())
    .run();
  await audit(db, actor, "meal.create", "meal", id, 'Planned "' + m.title + '" for ' + m.slot + " on " + m.date, { space_id: spaceId });
  return mealOut(await requireRow<MealRow>(db, "meal_plans", id));
}

/**
 * Appends the ingredients of the given meals to a shopping list, skipping anything already on it unchecked.
 * Without list_id it uses the first list in the space named like "Groceries" or "Shopping", and creates
 * "Groceries" when there is none and the caller may create lists there.
 */
async function sendToList(
  env: Env,
  actor: Actor,
  scopes: readonly Scope[] | undefined,
  member: AuthenticatedMember | undefined,
  spaceId: string,
  meals: { title: string; date: string; ingredients: string[] }[],
  requestedListId: string | undefined,
): Promise<Response> {
  const db = env.DB;
  const scopeDenied = requireScope(scopes, "lists:write");
  if (scopeDenied) return scopeDenied;

  // First mention wins; the note says which meals need the ingredient.
  const wanted = new Map<string, { text: string; meals: string[] }>();
  for (const m of meals) {
    for (const text of m.ingredients) {
      const key = text.toLowerCase();
      const label = m.title + " (" + m.date + ")";
      const seen = wanted.get(key);
      if (!seen) wanted.set(key, { text, meals: [label] });
      else if (!seen.meals.includes(label)) seen.meals.push(label);
    }
  }
  if (wanted.size === 0) return errorResponse(400, "no_ingredients", "there are no ingredients to add");
  if (wanted.size > MAX_INGREDIENTS_PER_SEND) return errorResponse(400, "invalid_request", "too many ingredients; send fewer days at once");

  let list = requestedListId
    ? await db.prepare("SELECT id, space_id, name FROM lists WHERE id = ?1").bind(requestedListId).first<{ id: string; space_id: string; name: string }>()
    : await db
        .prepare(
          "SELECT id, space_id, name FROM lists WHERE space_id = ?1 AND archived = 0 AND (lower(name) LIKE '%grocer%' OR lower(name) LIKE '%shopping%') " +
            "ORDER BY (lower(name) LIKE '%grocer%') DESC, created_at ASC LIMIT 1",
        )
        .bind(spaceId)
        .first<{ id: string; space_id: string; name: string }>();
  if (!list) {
    if (requestedListId) throw new NotFoundError("list not found");
    if (member && (await getMemberSpaceRole(db, member, spaceId)) !== "edit") {
      return errorResponse(409, "no_grocery_list", "this space has no grocery list; pass list_id or ask someone who can edit the space to create one");
    }
    const created = await createList(db, actor, "Groceries", spaceId);
    list = { id: created.id, space_id: created.space_id, name: created.name };
  }
  const denied = await requireAccess(db, scopes, member, "lists:write", list.space_id, "use");
  if (denied) return denied;

  const existing = await db.prepare("SELECT lower(text) AS t FROM list_items WHERE list_id = ?1 AND checked = 0 LIMIT " + MAX_LIST_ITEMS).bind(list.id).all<{ t: string }>();
  const onList = new Set((existing.results ?? []).map((r) => r.t));
  const all = [...wanted.entries()];
  const toAdd = all.filter(([key]) => !onList.has(key)).map(([, v]) => v);
  if (toAdd.length > 0) {
    const listId = list.id;
    const now = Date.now();
    await db.batch([
      bumpListStmt(db, listId, actor, now),
      ...toAdd.flatMap((i) => addItemStmts(db, actor, listId, crypto.randomUUID(), { text: i.text, notes: ("For " + i.meals.join(", ")).slice(0, 2000) }, now)),
    ]);
  }
  return json(200, { list_id: list.id, list_name: list.name, added: toAdd.map((i) => i.text), already_listed: all.filter(([key]) => onList.has(key)).map(([, v]) => v.text) });
}

/**
 * Handles /meals routes under prefix ("/api" or "/api/bot"). Reads need planners:read + 'view', writes need
 * planners:write + 'use', and sending to a list also needs lists:write + 'use' in the list's space.
 */
export async function handleMeals(
  request: Request,
  env: Env,
  actor: Actor,
  prefix: string,
  url: URL,
  scopes?: readonly Scope[],
  member?: AuthenticatedMember,
): Promise<Response | null> {
  const path = url.pathname.replace(/\/+$/, "");
  if (path !== prefix + "/meals" && !path.startsWith(prefix + "/meals/")) return null;
  const seg = path.slice(prefix.length + "/meals".length).split("/").filter((s) => s.length > 0);
  const method = request.method.toUpperCase();
  const db = env.DB;
  const today = localDate(Date.now(), roomTimeZone(env));
  const notFound = () => errorResponse(404, "not_found", "not found");
  const access = (scope: Scope, spaceId: string, role: "view" | "use") => requireAccess(db, scopes, member, scope, spaceId, role);

  // ---- requests and favourites ----
  if (seg[0] === "requests" || seg[0] === "favourites") {
    const isRequest = seg[0] === "requests";
    const table: MealTable = isRequest ? "meal_requests" : "meal_favourites";
    if (seg.length === 1) {
      if (method === "GET") {
        const denied = requireScope(scopes, "planners:read");
        if (denied) return denied;
        const cf = await resolveCollectionFilter(db, url, member);
        if (!cf.ok) return cf.response;
        if (isRequest) {
          const status = url.searchParams.get("status") ?? "open";
          if (!["open", "scheduled", "dismissed", "all"].includes(status)) return errorResponse(400, "invalid_request", "status must be open, scheduled, dismissed, or all");
          const rows = await db
            .prepare("SELECT * FROM meal_requests WHERE " + SPACE_CLAUSE + " AND (?2 = 'all' OR status = ?2) ORDER BY created_at DESC LIMIT 200")
            .bind(spaceIdsJson(cf.filter), status)
            .all<RequestRow>();
          return json(200, { requests: (rows.results ?? []).map(requestOut) });
        }
        const rows = await db
          .prepare("SELECT " + FAVOURITE_COLUMNS + " FROM meal_favourites f WHERE " + SPACE_CLAUSE + " ORDER BY f.title COLLATE NOCASE ASC LIMIT 500")
          .bind(spaceIdsJson(cf.filter), today)
          .all<FavouriteRow>();
        return json(200, { favourites: (rows.results ?? []).map(favouriteOut) });
      }
      if (method !== "POST") return methodNotAllowed("GET, POST");
      const denied = requireScope(scopes, "planners:write");
      if (denied) return denied;
      const id = crypto.randomUUID();
      const now = Date.now();
      if (isRequest) {
        const b = await readJsonBody(request, mealRequestCreateBody);
        if (!b.ok) return b.response;
        const sc = await checkCreateInSpace(db, member, b.value.space_id, "use");
        if (!sc.ok) return sc.response;
        if (member && b.value.requested_by !== undefined && b.value.requested_by !== member.id) {
          return errorResponse(403, "forbidden", "bots can only make requests as themselves");
        }
        await assertMember(env, "requested_by", b.value.requested_by);
        await db
          .prepare("INSERT INTO meal_requests (id, space_id, title, notes, requested_by, updated_by, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)")
          .bind(id, sc.spaceId, b.value.title, b.value.notes ?? null, b.value.requested_by ?? actor.id, actor.id, now)
          .run();
        await audit(db, actor, "meal.request", "meal_request", id, 'Requested "' + b.value.title + '"', { space_id: sc.spaceId });
        return json(201, { request: requestOut(await requireRow<RequestRow>(db, table, id)) });
      }
      const b = await readJsonBody(request, favouriteCreateBody);
      if (!b.ok) return b.response;
      const sc = await checkCreateInSpace(db, member, b.value.space_id, "use");
      if (!sc.ok) return sc.response;
      await db
        .prepare(
          "INSERT INTO meal_favourites (id, space_id, title, notes, ingredients, tags, last_made_at, created_by, updated_by, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, ?9, ?9)",
        )
        .bind(id, sc.spaceId, b.value.title, b.value.notes ?? null, JSON.stringify(b.value.ingredients ?? []), JSON.stringify(b.value.tags ?? []), b.value.last_made_at ?? null, actor.id, now)
        .run();
      await audit(db, actor, "meal.favourite.create", "meal_favourite", id, 'Added favourite "' + b.value.title + '"', { space_id: sc.spaceId });
      return json(201, { favourite: await getFavourite(db, id, today) });
    }

    const id = seg[1];
    if (!id || !UUID_RE.test(id)) return notFound();
    const scopeDenied = requireScope(scopes, "planners:write");
    if (scopeDenied) return scopeDenied;
    const row = await requireRow<RequestRow | FavouriteRow>(db, table, id);
    const denied = await access("planners:write", row.space_id, "use");
    if (denied) return denied;

    // One-click "put this on a day" for a request or a favourite.
    if (seg.length === 3 && seg[2] === "schedule") {
      if (method !== "POST") return methodNotAllowed("POST");
      const b = await readJsonBody(request, mealScheduleBody);
      if (!b.ok) return b.response;
      await assertOwner(env, "assigned_to", b.value.assigned_to);
      const input = { ...b.value, title: row.title, notes: b.value.notes === undefined ? row.notes : b.value.notes };
      if (!isRequest) {
        const ingredients = b.value.ingredients ?? strings((row as FavouriteRow).ingredients);
        return json(201, { meal: await insertMeal(db, actor, row.space_id, { ...input, ingredients }, { favourite_id: id }) });
      }
      // Claim the request first so two people promoting it at once cannot both plan it.
      const claimed = await db
        .prepare("UPDATE meal_requests SET status = 'scheduled', updated_by = ?2, updated_at = ?3 WHERE id = ?1 AND status = 'open'")
        .bind(id, actor.id, Date.now())
        .run();
      if (claimed.meta.changes === 0) return errorResponse(409, "already_handled", "this request is already scheduled or dismissed");
      const meal = await insertMeal(db, actor, row.space_id, input, { request_id: id });
      return json(201, { meal, request: requestOut(await requireRow<RequestRow>(db, table, id)) });
    }
    if (seg.length !== 2) return notFound();
    if (method === "PATCH") {
      const b = isRequest ? await readJsonBody(request, mealRequestPatchBody) : await readJsonBody(request, favouritePatchBody);
      if (!b.ok) return b.response;
      await updateRow(db, table, id, actor, b.value);
      await audit(db, actor, isRequest ? "meal.request.update" : "meal.favourite.update", isRequest ? "meal_request" : "meal_favourite", id, 'Updated "' + (b.value.title ?? row.title) + '"');
      return json(200, isRequest ? { request: requestOut(await requireRow<RequestRow>(db, table, id)) } : { favourite: await getFavourite(db, id, today) });
    }
    if (method === "DELETE") {
      await db.prepare("DELETE FROM " + table + " WHERE id = ?1").bind(id).run();
      await audit(db, actor, isRequest ? "meal.request.delete" : "meal.favourite.delete", isRequest ? "meal_request" : "meal_favourite", id, 'Deleted "' + row.title + '"');
      return json(200, { deleted: true, id });
    }
    return methodNotAllowed("PATCH, DELETE");
  }

  // ---- the plan itself ----
  if (seg.length === 0) {
    if (method === "GET") {
      const denied = requireScope(scopes, "planners:read");
      if (denied) return denied;
      const cf = await resolveCollectionFilter(db, url, member);
      if (!cf.ok) return cf.response;
      const from = url.searchParams.get("from") ?? today;
      const days = url.searchParams.get("days") ?? "7";
      if (!isoDate.safeParse(from).success) return errorResponse(400, "invalid_request", "from must be YYYY-MM-DD");
      if (!/^\d{1,2}$/.test(days) || Number(days) < 1 || Number(days) > 62) return errorResponse(400, "invalid_request", "days must be 1-62");
      return json(200, { from, days: Number(days), meals: await listMeals(db, cf.filter, from, addDays(from, Number(days) - 1)) });
    }
    if (method !== "POST") return methodNotAllowed("GET, POST");
    const denied = requireScope(scopes, "planners:write");
    if (denied) return denied;
    const b = await readJsonBody(request, mealCreateBody);
    if (!b.ok) return b.response;
    const sc = await checkCreateInSpace(db, member, b.value.space_id, "use");
    if (!sc.ok) return sc.response;
    await assertOwner(env, "assigned_to", b.value.assigned_to);
    const fav = b.value.favourite_id
      ? await db.prepare("SELECT * FROM meal_favourites WHERE id = ?1 AND space_id = ?2").bind(b.value.favourite_id, sc.spaceId).first<FavouriteRow>()
      : null;
    if (b.value.favourite_id && !fav) throw new InvalidInputError("favourite_id must be a favourite in the same space");
    const meal = {
      ...b.value,
      title: b.value.title ?? fav?.title ?? "",
      notes: b.value.notes === undefined ? fav?.notes : b.value.notes,
      ingredients: b.value.ingredients ?? (fav ? strings(fav.ingredients) : []),
    };
    return json(201, { meal: await insertMeal(db, actor, sc.spaceId, meal, { favourite_id: b.value.favourite_id }) });
  }

  if (seg.length === 1 && seg[0] === "to-list") {
    if (method !== "POST") return methodNotAllowed("POST");
    const denied = requireScope(scopes, "planners:read");
    if (denied) return denied;
    const b = await readJsonBody(request, weekToListBody);
    if (!b.ok) return b.response;
    const sc = await checkCreateInSpace(db, member, b.value.space_id, "view");
    if (!sc.ok) return sc.response;
    const meals = await listMeals(db, { spaceId: sc.spaceId }, b.value.from, addDays(b.value.from, b.value.days - 1));
    return sendToList(env, actor, scopes, member, sc.spaceId, meals, b.value.list_id);
  }

  const id = seg[0];
  if (!id || !UUID_RE.test(id)) return notFound();
  const scopeDenied = requireScope(scopes, method === "GET" || seg[1] === "to-list" ? "planners:read" : "planners:write");
  if (scopeDenied) return scopeDenied;
  const row = await requireRow<MealRow>(db, "meal_plans", id);
  if (seg.length === 2 && seg[1] === "to-list") {
    if (method !== "POST") return methodNotAllowed("POST");
    const denied = await access("planners:read", row.space_id, "view");
    if (denied) return denied;
    const b = await readJsonBody(request, mealToListBody, true);
    if (!b.ok) return b.response;
    return sendToList(env, actor, scopes, member, row.space_id, [mealOut(row)], b.value.list_id);
  }
  if (seg.length !== 1) return notFound();
  const denied = method === "GET" ? await access("planners:read", row.space_id, "view") : await access("planners:write", row.space_id, "use");
  if (denied) return denied;
  if (method === "GET") return json(200, { meal: mealOut(row) });
  if (method === "PATCH") {
    const b = await readJsonBody(request, mealPatchBody);
    if (!b.ok) return b.response;
    await assertOwner(env, "assigned_to", b.value.assigned_to, row.assigned_to);
    await updateRow(db, "meal_plans", id, actor, b.value);
    await audit(db, actor, "meal.update", "meal", id, 'Updated meal "' + (b.value.title ?? row.title) + '"');
    return json(200, { meal: mealOut(await requireRow<MealRow>(db, "meal_plans", id)) });
  }
  if (method === "DELETE") {
    await db.batch([
      db.prepare("DELETE FROM meal_plans WHERE id = ?1").bind(id),
      // Taking a requested meal off the plan puts the request back in the queue.
      db.prepare("UPDATE meal_requests SET status = 'open', updated_by = ?2, updated_at = ?3 WHERE id = ?1 AND status = 'scheduled'").bind(row.request_id, actor.id, Date.now()),
    ]);
    await audit(db, actor, "meal.delete", "meal", id, 'Removed meal "' + row.title + '" from ' + row.date);
    return json(200, { deleted: true, id });
  }
  return methodNotAllowed("GET, PATCH, DELETE");
}
