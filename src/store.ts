// Shared Lists / Planners / Trackers storage and the audit log. All SQL is parameterized.
import { iso } from "./util";

export interface Actor {
  id: string; // member id | human email
  kind: "bot" | "human" | "system";
  name?: string; // optional display name (e.g. member.display_name for bots)
}

export class NotFoundError extends Error {}

/** Thrown when expected_version does not match the stored version. */
export class VersionConflictError extends Error {
  constructor(
    public readonly entityType: string,
    public readonly entityId: string,
    public readonly currentVersion: number,
  ) {
    super("version conflict");
  }
}

/** A reference in the request (owner, parent, member, list) is not usable. Mapped to 400 invalid_request. */
export class InvalidInputError extends Error {}

const flag = (v: unknown) => (v === undefined ? 0 : 1);

export function checkVersion(entityType: string, id: string, current: number, expected: number | undefined): void {
  if (expected !== undefined && expected !== current) throw new VersionConflictError(entityType, id, current);
}

export function auditStmt(
  db: D1Database,
  actor: Actor,
  action: string,
  entityType: string | null,
  entityId: string | null,
  summary: string,
  details?: unknown,
): D1PreparedStatement {
  return db
    .prepare(
      "INSERT INTO bot_activity (id, actor, actor_kind, action, entity_type, entity_id, summary, details, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
    )
    .bind(
      crypto.randomUUID(),
      actor.id,
      actor.kind,
      action,
      entityType,
      entityId,
      summary.slice(0, 300),
      details === undefined ? null : JSON.stringify(details).slice(0, 4000),
      Date.now(),
    );
}

export async function audit(...args: Parameters<typeof auditStmt>): Promise<void> {
  await auditStmt(...args).run();
}

export interface ActivityRow {
  seq: number;
  id: string;
  actor: string;
  actor_kind: string;
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  summary: string;
  details: string | null;
  created_at: number;
}

export async function listActivity(db: D1Database, limit: number, beforeSeq: number | null, actor: string | null) {
  const rows = await db
    .prepare(
      "SELECT * FROM bot_activity WHERE (?1 IS NULL OR seq < ?1) AND (?2 IS NULL OR actor = ?2) ORDER BY seq DESC LIMIT ?3",
    )
    .bind(beforeSeq, actor, limit + 1)
    .all<ActivityRow>();
  const all = rows.results ?? [];
  const page = all.slice(0, limit);
  const last = page[page.length - 1];
  return {
    activity: page.map((r) => ({
      seq: r.seq,
      id: r.id,
      actor: r.actor,
      actor_kind: r.actor_kind,
      action: r.action,
      entity_type: r.entity_type,
      entity_id: r.entity_id,
      summary: r.summary,
      details: r.details ? (JSON.parse(r.details) as unknown) : null,
      created_at: iso(r.created_at),
    })),
    next_before: all.length > limit && last ? last.seq : null,
  };
}

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------

export interface SpaceFilter {
  spaceId?: string;
  allowedSpaceIds?: readonly string[];
}

interface ListRow {
  id: string;
  space_id: string;
  name: string;
  archived: number;
  version: number;
  created_by: string;
  updated_by: string;
  created_at: number;
  updated_at: number;
}
interface ItemRow {
  id: string;
  list_id: string;
  text: string;
  checked: number;
  position: number;
  category: string | null;
  notes: string | null;
  quantity: string | null;
  assignee: string | null;
  due_date: string | null;
  url: string | null;
  created_by: string;
  updated_by: string;
  created_at: number;
  updated_at: number;
}

export interface ItemInput {
  text?: string;
  checked?: boolean;
  category?: string | null;
  notes?: string | null;
  quantity?: string | null;
  assignee?: string | null;
  due_date?: string | null;
  url?: string | null;
}

const listOut = (r: ListRow) => ({
  id: r.id,
  space_id: r.space_id,
  name: r.name,
  archived: r.archived === 1,
  version: r.version,
  created_by: r.created_by,
  updated_by: r.updated_by,
  created_at: iso(r.created_at),
  updated_at: iso(r.updated_at),
});
const itemOut = (r: ItemRow, commentCount = 0) => ({
  id: r.id,
  list_id: r.list_id,
  text: r.text,
  checked: r.checked === 1,
  position: r.position,
  category: r.category ?? null,
  notes: r.notes ?? null,
  quantity: r.quantity ?? null,
  assignee: r.assignee ?? null,
  due_date: r.due_date ?? null,
  url: r.url ?? null,
  comment_count: commentCount,
  created_by: r.created_by,
  updated_by: r.updated_by,
  created_at: iso(r.created_at),
  updated_at: iso(r.updated_at),
});

async function commentCountsByType(db: D1Database, entityType: "list_item" | "planner"): Promise<Map<string, number>> {
  const rows = await db
    .prepare("SELECT entity_id, COUNT(*) AS cnt FROM item_comments WHERE entity_type = ?1 GROUP BY entity_id")
    .bind(entityType)
    .all<{ entity_id: string; cnt: number }>();
  const map = new Map<string, number>();
  for (const r of rows.results ?? []) map.set(r.entity_id, Number(r.cnt));
  return map;
}

export async function getLists(db: D1Database, includeArchived: boolean, filter?: SpaceFilter) {
  const allowedSet = filter?.allowedSpaceIds ? new Set(filter.allowedSpaceIds) : null;
  if (allowedSet && allowedSet.size === 0) return [];
  const [lists, items, counts] = await Promise.all([
    filter?.spaceId
      ? db
          .prepare("SELECT * FROM lists WHERE (?1 = 1 OR archived = 0) AND space_id = ?2 ORDER BY created_at ASC LIMIT 500")
          .bind(includeArchived ? 1 : 0, filter.spaceId)
          .all<ListRow>()
      : db
          .prepare("SELECT * FROM lists WHERE (?1 = 1 OR archived = 0) ORDER BY created_at ASC LIMIT 500")
          .bind(includeArchived ? 1 : 0)
          .all<ListRow>(),
    db.prepare("SELECT * FROM list_items ORDER BY position ASC, created_at ASC LIMIT 10000").all<ItemRow>(),
    commentCountsByType(db, "list_item"),
  ]);
  const filteredLists = (lists.results ?? []).filter((l) => !allowedSet || allowedSet.has(l.space_id));
  const byList = new Map<string, ReturnType<typeof itemOut>[]>();
  for (const it of items.results ?? []) {
    const arr = byList.get(it.list_id) ?? [];
    arr.push(itemOut(it, counts.get(it.id) ?? 0));
    byList.set(it.list_id, arr);
  }
  return filteredLists.map((l) => ({ ...listOut(l), items: byList.get(l.id) ?? [] }));
}

export async function getListSpaceId(db: D1Database, id: string): Promise<string> {
  const row = await db.prepare("SELECT space_id FROM lists WHERE id = ?1").bind(id).first<{ space_id: string }>();
  if (!row) throw new NotFoundError("list not found");
  return row.space_id;
}

export async function getList(db: D1Database, id: string) {
  const l = await db.prepare("SELECT * FROM lists WHERE id = ?1").bind(id).first<ListRow>();
  if (!l) throw new NotFoundError("list not found");
  const [items, counts] = await Promise.all([
    db.prepare("SELECT * FROM list_items WHERE list_id = ?1 ORDER BY position ASC, created_at ASC LIMIT 5000").bind(id).all<ItemRow>(),
    db
      .prepare(
        "SELECT c.entity_id, COUNT(*) AS cnt FROM item_comments c INNER JOIN list_items i ON i.id = c.entity_id WHERE c.entity_type = 'list_item' AND i.list_id = ?1 GROUP BY c.entity_id",
      )
      .bind(id)
      .all<{ entity_id: string; cnt: number }>(),
  ]);
  const countMap = new Map<string, number>();
  for (const r of counts.results ?? []) countMap.set(r.entity_id, Number(r.cnt));
  return { ...listOut(l), items: (items.results ?? []).map((it) => itemOut(it, countMap.get(it.id) ?? 0)) };
}

async function requireList(db: D1Database, id: string): Promise<ListRow> {
  const l = await db.prepare("SELECT * FROM lists WHERE id = ?1").bind(id).first<ListRow>();
  if (!l) throw new NotFoundError("list not found");
  return l;
}
async function requireItem(db: D1Database, listId: string, itemId: string): Promise<ItemRow> {
  const it = await db.prepare("SELECT * FROM list_items WHERE id = ?1 AND list_id = ?2").bind(itemId, listId).first<ItemRow>();
  if (!it) throw new NotFoundError("item not found");
  return it;
}

/** Bumps the parent list version, atomically enforcing expected_version when given. */
export function bumpListStmt(db: D1Database, id: string, actor: Actor, now: number, expectedVersion?: number): D1PreparedStatement {
  return db
    .prepare("UPDATE lists SET version = version + 1, updated_by = ?2, updated_at = ?3 WHERE id = ?1 AND (?4 IS NULL OR version = ?4)")
    .bind(id, actor.id, now, expectedVersion ?? null);
}
async function bumpList(db: D1Database, id: string, actor: Actor, now: number, expectedVersion?: number) {
  const res = await bumpListStmt(db, id, actor, now, expectedVersion).run();
  if (res.meta.changes === 0) throw new VersionConflictError("list", id, (await requireList(db, id)).version);
}

export async function createList(db: D1Database, actor: Actor, name: string, spaceId = "household") {
  const id = crypto.randomUUID();
  const now = Date.now();
  await db
    .prepare("INSERT INTO lists (id, space_id, name, created_by, updated_by, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?5)")
    .bind(id, spaceId, name, actor.id, now)
    .run();
  await audit(db, actor, "list.create", "list", id, 'Created list "' + name + '"', { space_id: spaceId });
  return getList(db, id);
}

export async function patchList(
  db: D1Database,
  actor: Actor,
  id: string,
  patch: { name?: string; archived?: boolean },
  expectedVersion?: number,
) {
  const before = await requireList(db, id);
  checkVersion("list", id, before.version, expectedVersion);
  const now = Date.now();
  const res = await db
    .prepare(
      "UPDATE lists SET name = COALESCE(?2, name), archived = COALESCE(?3, archived), version = version + 1, updated_by = ?4, updated_at = ?5 WHERE id = ?1 AND version = ?6",
    )
    .bind(id, patch.name ?? null, patch.archived === undefined ? null : patch.archived ? 1 : 0, actor.id, now, before.version)
    .run();
  if (res.meta.changes === 0) throw new VersionConflictError("list", id, (await requireList(db, id)).version);
  await audit(db, actor, "list.update", "list", id, "Updated list", patch);
  return getList(db, id);
}

export async function deleteList(db: D1Database, actor: Actor, id: string, expectedVersion?: number) {
  const l = await requireList(db, id);
  checkVersion("list", id, l.version, expectedVersion);
  await db.batch([
    db.prepare("DELETE FROM item_comments WHERE entity_type = 'list_item' AND entity_id IN (SELECT id FROM list_items WHERE list_id = ?1)").bind(id),
    db.prepare("DELETE FROM list_items WHERE list_id = ?1").bind(id),
    db.prepare("DELETE FROM lists WHERE id = ?1").bind(id),
  ]);
  await audit(db, actor, "list.delete", "list", id, 'Deleted list "' + l.name + '"');
}

/** Statements that append one item (row + audit entry). The caller bumps the list version. */
export function addItemStmts(db: D1Database, actor: Actor, listId: string, id: string, item: ItemInput & { text: string }, now: number): D1PreparedStatement[] {
  const insert = db
    .prepare(
      "INSERT INTO list_items (id, list_id, text, position, category, notes, quantity, assignee, due_date, url, created_by, updated_by, created_at, updated_at) " +
        "VALUES (?1, ?2, ?3, (SELECT COALESCE(MAX(position), 0) + 1 FROM list_items WHERE list_id = ?2), ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10, ?11, ?11)",
    )
    .bind(
      id,
      listId,
      item.text,
      item.category ?? null,
      item.notes ?? null,
      item.quantity ?? null,
      item.assignee ?? null,
      item.due_date ?? null,
      item.url ?? null,
      actor.id,
      now,
    );
  return [insert, auditStmt(db, actor, "list.item.add", "list_item", id, 'Added "' + item.text + '"', { list_id: listId })];
}

export async function addItem(
  db: D1Database,
  actor: Actor,
  listId: string,
  input: string | (ItemInput & { text: string }),
  expectedVersion?: number,
  id: string = crypto.randomUUID(),
) {
  await requireList(db, listId);
  const item = typeof input === "string" ? { text: input } : input;
  const now = Date.now();
  await bumpList(db, listId, actor, now, expectedVersion);
  await db.batch(addItemStmts(db, actor, listId, id, item, now));
  return getList(db, listId);
}

/** Statements that update one item (row + audit entry). The caller bumps the list version. */
export function patchItemStmts(
  db: D1Database,
  actor: Actor,
  listId: string,
  itemId: string,
  patch: ItemInput,
  beforeText: string,
  now: number,
): D1PreparedStatement[] {
  const update = db
    .prepare(
      "UPDATE list_items SET " +
        "text = CASE WHEN ?3 = 1 THEN ?4 ELSE text END, " +
        "checked = CASE WHEN ?5 = 1 THEN ?6 ELSE checked END, " +
        "category = CASE WHEN ?7 = 1 THEN ?8 ELSE category END, " +
        "notes = CASE WHEN ?9 = 1 THEN ?10 ELSE notes END, " +
        "quantity = CASE WHEN ?11 = 1 THEN ?12 ELSE quantity END, " +
        "assignee = CASE WHEN ?13 = 1 THEN ?14 ELSE assignee END, " +
        "due_date = CASE WHEN ?15 = 1 THEN ?16 ELSE due_date END, " +
        "url = CASE WHEN ?17 = 1 THEN ?18 ELSE url END, " +
        "updated_by = ?19, updated_at = ?20 WHERE id = ?1 AND list_id = ?2",
    )
    .bind(
      itemId,
      listId,
      flag(patch.text), patch.text ?? null,
      flag(patch.checked), patch.checked === undefined ? null : patch.checked ? 1 : 0,
      flag(patch.category), patch.category ?? null,
      flag(patch.notes), patch.notes ?? null,
      flag(patch.quantity), patch.quantity ?? null,
      flag(patch.assignee), patch.assignee ?? null,
      flag(patch.due_date), patch.due_date ?? null,
      flag(patch.url), patch.url ?? null,
      actor.id,
      now,
    );
  const action = patch.checked === undefined ? "list.item.update" : patch.checked ? "list.item.check" : "list.item.uncheck";
  return [update, auditStmt(db, actor, action, "list_item", itemId, 'Updated "' + (patch.text ?? beforeText) + '"', { list_id: listId })];
}

export async function patchItem(
  db: D1Database,
  actor: Actor,
  listId: string,
  itemId: string,
  patch: ItemInput,
  expectedVersion?: number,
) {
  const before = await requireItem(db, listId, itemId);
  const now = Date.now();
  await bumpList(db, listId, actor, now, expectedVersion);
  await db.batch(patchItemStmts(db, actor, listId, itemId, patch, before.text, now));
  return getList(db, listId);
}

/** Statements that delete one item with its comments. The caller bumps the list version. */
export function deleteItemStmts(db: D1Database, actor: Actor, listId: string, itemId: string, beforeText: string): D1PreparedStatement[] {
  return [
    db.prepare("DELETE FROM item_comments WHERE entity_type = 'list_item' AND entity_id = ?1").bind(itemId),
    db.prepare("DELETE FROM list_items WHERE id = ?1 AND list_id = ?2").bind(itemId, listId),
    auditStmt(db, actor, "list.item.delete", "list_item", itemId, 'Removed "' + beforeText + '"', { list_id: listId }),
  ];
}

export async function deleteItem(db: D1Database, actor: Actor, listId: string, itemId: string, expectedVersion?: number) {
  const it = await requireItem(db, listId, itemId);
  const now = Date.now();
  await bumpList(db, listId, actor, now, expectedVersion);
  await db.batch(deleteItemStmts(db, actor, listId, itemId, it.text));
  return getList(db, listId);
}

// ---------------------------------------------------------------------------
// Planners
// ---------------------------------------------------------------------------

interface PlannerRow {
  id: string;
  space_id: string;
  title: string;
  notes: string | null;
  starts_at: string | null;
  ends_at: string | null;
  location: string | null;
  status: string;
  owner: string | null;
  parent_id: string | null;
  version: number;
  created_by: string;
  updated_by: string;
  created_at: number;
  updated_at: number;
}
const plannerOut = (r: PlannerRow, commentCount = 0) => ({
  ...r,
  comment_count: commentCount,
  created_at: iso(r.created_at),
  updated_at: iso(r.updated_at),
});

export interface PlannerInput {
  title?: string;
  notes?: string | null;
  starts_at?: string | null;
  ends_at?: string | null;
  location?: string | null;
  status?: "proposed" | "confirmed" | "cancelled";
  /** A member id, "both" (joint: everyone), "tbd", or null. Callers validate that the member exists. */
  owner?: string | null;
  /** The trip this plan belongs to. Nesting is one level deep. */
  parent_id?: string | null;
}

export async function getPlanners(db: D1Database, filter?: SpaceFilter) {
  const allowedSet = filter?.allowedSpaceIds ? new Set(filter.allowedSpaceIds) : null;
  if (allowedSet && allowedSet.size === 0) return [];
  const [rows, counts] = await Promise.all([
    filter?.spaceId
      ? db
          .prepare("SELECT * FROM planners WHERE space_id = ?1 ORDER BY (starts_at IS NULL) ASC, starts_at ASC, created_at ASC LIMIT 1000")
          .bind(filter.spaceId)
          .all<PlannerRow>()
      : db.prepare("SELECT * FROM planners ORDER BY (starts_at IS NULL) ASC, starts_at ASC, created_at ASC LIMIT 1000").all<PlannerRow>(),
    commentCountsByType(db, "planner"),
  ]);
  return (rows.results ?? [])
    .filter((r) => !allowedSet || allowedSet.has(r.space_id))
    .map((r) => plannerOut(r, counts.get(r.id) ?? 0));
}

export async function getPlannerSpaceId(db: D1Database, id: string): Promise<string> {
  const row = await db.prepare("SELECT space_id FROM planners WHERE id = ?1").bind(id).first<{ space_id: string }>();
  if (!row) throw new NotFoundError("planner not found");
  return row.space_id;
}

export async function getPlanner(db: D1Database, id: string) {
  const [r, cnt] = await Promise.all([
    db.prepare("SELECT * FROM planners WHERE id = ?1").bind(id).first<PlannerRow>(),
    db.prepare("SELECT COUNT(*) AS cnt FROM item_comments WHERE entity_type = 'planner' AND entity_id = ?1").bind(id).first<{ cnt: number }>(),
  ]);
  if (!r) throw new NotFoundError("planner not found");
  return plannerOut(r, Number(cnt?.cnt ?? 0));
}

/**
 * Checks that a plan may be nested under parentId: same space, one level deep, never under itself.
 * One level keeps trips simple and makes cycles impossible.
 */
export async function assertPlannerParent(db: D1Database, spaceId: string, parentId: string, plannerId?: string): Promise<void> {
  if (parentId === plannerId) throw new InvalidInputError("a plan cannot be its own parent");
  const [parent, child] = await Promise.all([
    db.prepare("SELECT space_id, parent_id FROM planners WHERE id = ?1").bind(parentId).first<{ space_id: string; parent_id: string | null }>(),
    plannerId ? db.prepare("SELECT 1 AS ok FROM planners WHERE parent_id = ?1 LIMIT 1").bind(plannerId).first<{ ok: number }>() : null,
  ]);
  if (!parent || parent.space_id !== spaceId) throw new InvalidInputError("parent_id must be a plan in the same space");
  if (parent.parent_id !== null) throw new InvalidInputError("parent_id is already nested inside another plan");
  if (child) throw new InvalidInputError("a plan that contains other plans cannot be nested");
}

export function createPlannerStmts(db: D1Database, actor: Actor, id: string, spaceId: string, input: PlannerInput & { title: string }, now: number): D1PreparedStatement[] {
  const insert = db
    .prepare(
      "INSERT INTO planners (id, space_id, title, notes, starts_at, ends_at, location, status, created_by, updated_by, created_at, updated_at, owner, parent_id) " +
        "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9, ?10, ?10, ?11, ?12)",
    )
    .bind(
      id,
      spaceId,
      input.title,
      input.notes ?? null,
      input.starts_at ?? null,
      input.ends_at ?? null,
      input.location ?? null,
      input.status ?? "proposed",
      actor.id,
      now,
      input.owner ?? null,
      input.parent_id ?? null,
    );
  return [insert, auditStmt(db, actor, "planner.create", "planner", id, 'Created plan "' + input.title + '"', { space_id: spaceId })];
}

export async function createPlanner(db: D1Database, actor: Actor, input: PlannerInput & { title: string; space_id?: string }) {
  const id = crypto.randomUUID();
  const spaceId = input.space_id ?? "household";
  if (input.parent_id) await assertPlannerParent(db, spaceId, input.parent_id);
  await db.batch(createPlannerStmts(db, actor, id, spaceId, input, Date.now()));
  return getPlanner(db, id);
}

/** Updates one plan. Pass version to update only when the stored version still matches. */
export function patchPlannerStmt(db: D1Database, actor: Actor, id: string, input: PlannerInput, now: number, version: number | null): D1PreparedStatement {
  // Each field has a "set" flag so explicit null clears nullable fields while omitted fields stay unchanged.
  return db
    .prepare(
      "UPDATE planners SET title = CASE WHEN ?2 = 1 THEN ?3 ELSE title END, " +
        "notes = CASE WHEN ?4 = 1 THEN ?5 ELSE notes END, " +
        "starts_at = CASE WHEN ?6 = 1 THEN ?7 ELSE starts_at END, " +
        "ends_at = CASE WHEN ?8 = 1 THEN ?9 ELSE ends_at END, " +
        "location = CASE WHEN ?10 = 1 THEN ?11 ELSE location END, " +
        "status = CASE WHEN ?12 = 1 THEN ?13 ELSE status END, " +
        "owner = CASE WHEN ?14 = 1 THEN ?15 ELSE owner END, " +
        "parent_id = CASE WHEN ?16 = 1 THEN ?17 ELSE parent_id END, " +
        "version = version + 1, updated_by = ?18, updated_at = ?19 WHERE id = ?1 AND (?20 IS NULL OR version = ?20)",
    )
    .bind(
      id,
      flag(input.title), input.title ?? null,
      flag(input.notes), input.notes ?? null,
      flag(input.starts_at), input.starts_at ?? null,
      flag(input.ends_at), input.ends_at ?? null,
      flag(input.location), input.location ?? null,
      flag(input.status), input.status ?? null,
      flag(input.owner), input.owner ?? null,
      flag(input.parent_id), input.parent_id ?? null,
      actor.id, now, version,
    );
}

export async function patchPlanner(db: D1Database, actor: Actor, id: string, input: PlannerInput, expectedVersion?: number) {
  const before = await getPlanner(db, id);
  checkVersion("planner", id, before.version, expectedVersion);
  if (input.parent_id) await assertPlannerParent(db, before.space_id, input.parent_id, id);
  const pres = await patchPlannerStmt(db, actor, id, input, Date.now(), before.version).run();
  if (pres.meta.changes === 0) throw new VersionConflictError("planner", id, (await getPlanner(db, id)).version);
  await audit(db, actor, "planner.update", "planner", id, "Updated plan", input);
  return getPlanner(db, id);
}

/** Deletes a plan with its comments. Plans nested inside it are kept and un-nested (ON DELETE SET NULL). */
export function deletePlannerStmts(db: D1Database, actor: Actor, id: string, title: string): D1PreparedStatement[] {
  return [
    db.prepare("DELETE FROM item_comments WHERE entity_type = 'planner' AND entity_id = ?1").bind(id),
    db.prepare("DELETE FROM planners WHERE id = ?1").bind(id),
    auditStmt(db, actor, "planner.delete", "planner", id, 'Deleted plan "' + title + '"'),
  ];
}

export async function deletePlanner(db: D1Database, actor: Actor, id: string, expectedVersion?: number) {
  const p = await getPlanner(db, id);
  checkVersion("planner", id, p.version, expectedVersion);
  await db.batch(deletePlannerStmts(db, actor, id, p.title));
}

// ---------------------------------------------------------------------------
// Trackers
// ---------------------------------------------------------------------------

interface TrackerRow {
  id: string;
  space_id: string;
  name: string;
  unit: string | null;
  target: number | null;
  version: number;
  created_by: string;
  updated_by: string;
  created_at: number;
  updated_at: number;
}
interface EntryRow {
  id: string;
  tracker_id: string;
  value: number;
  note: string | null;
  recorded_by: string;
  recorded_at: number;
}
const trackerOut = (r: TrackerRow) => ({ ...r, created_at: iso(r.created_at), updated_at: iso(r.updated_at) });
const entryOut = (r: EntryRow) => ({ ...r, recorded_at: iso(r.recorded_at) });

export async function getTrackers(db: D1Database, filter?: SpaceFilter) {
  const allowedSet = filter?.allowedSpaceIds ? new Set(filter.allowedSpaceIds) : null;
  if (allowedSet && allowedSet.size === 0) return [];
  const rows = filter?.spaceId
    ? await db.prepare("SELECT * FROM trackers WHERE space_id = ?1 ORDER BY created_at ASC LIMIT 500").bind(filter.spaceId).all<TrackerRow>()
    : await db.prepare("SELECT * FROM trackers ORDER BY created_at ASC LIMIT 500").all<TrackerRow>();
  const stats = await db
    .prepare(
      "SELECT tracker_id, COUNT(*) AS n, COALESCE(SUM(value), 0) AS total, MAX(recorded_at) AS last_at FROM tracker_entries GROUP BY tracker_id",
    )
    .all<{ tracker_id: string; n: number; total: number; last_at: number | null }>();
  const byId = new Map((stats.results ?? []).map((s) => [s.tracker_id, s]));
  return (rows.results ?? [])
    .filter((t) => !allowedSet || allowedSet.has(t.space_id))
    .map((t) => {
      const s = byId.get(t.id);
      return { ...trackerOut(t), entry_count: s?.n ?? 0, total: s?.total ?? 0, last_recorded_at: iso(s?.last_at ?? null) };
    });
}

export async function getTrackerSpaceId(db: D1Database, id: string): Promise<string> {
  const row = await db.prepare("SELECT space_id FROM trackers WHERE id = ?1").bind(id).first<{ space_id: string }>();
  if (!row) throw new NotFoundError("tracker not found");
  return row.space_id;
}

export async function getTracker(db: D1Database, id: string) {
  const t = await db.prepare("SELECT * FROM trackers WHERE id = ?1").bind(id).first<TrackerRow>();
  if (!t) throw new NotFoundError("tracker not found");
  const entries = await db
    .prepare("SELECT * FROM tracker_entries WHERE tracker_id = ?1 ORDER BY recorded_at DESC LIMIT 200")
    .bind(id)
    .all<EntryRow>();
  const agg = await db
    .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(value), 0) AS total FROM tracker_entries WHERE tracker_id = ?1")
    .bind(id)
    .first<{ n: number; total: number }>();
  return { ...trackerOut(t), entry_count: agg?.n ?? 0, total: agg?.total ?? 0, entries: (entries.results ?? []).map(entryOut) };
}

async function requireTracker(db: D1Database, id: string) {
  const t = await db.prepare("SELECT * FROM trackers WHERE id = ?1").bind(id).first<TrackerRow>();
  if (!t) throw new NotFoundError("tracker not found");
  return t;
}

export async function createTracker(db: D1Database, actor: Actor, input: { name: string; space_id?: string; unit?: string; target?: number }) {
  const id = crypto.randomUUID();
  const now = Date.now();
  const spaceId = input.space_id ?? "household";
  await db
    .prepare("INSERT INTO trackers (id, space_id, name, unit, target, created_by, updated_by, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7, ?7)")
    .bind(id, spaceId, input.name, input.unit ?? null, input.target ?? null, actor.id, now)
    .run();
  await audit(db, actor, "tracker.create", "tracker", id, 'Created tracker "' + input.name + '"', { space_id: spaceId });
  return getTracker(db, id);
}

export async function patchTracker(
  db: D1Database,
  actor: Actor,
  id: string,
  input: { name?: string; unit?: string | null; target?: number | null },
  expectedVersion?: number,
) {
  const before = await requireTracker(db, id);
  checkVersion("tracker", id, before.version, expectedVersion);
  const tres = await db
    .prepare(
      "UPDATE trackers SET name = CASE WHEN ?2 = 1 THEN ?3 ELSE name END, unit = CASE WHEN ?4 = 1 THEN ?5 ELSE unit END, " +
        "target = CASE WHEN ?6 = 1 THEN ?7 ELSE target END, version = version + 1, updated_by = ?8, updated_at = ?9 WHERE id = ?1 AND version = ?10",
    )
    .bind(id, flag(input.name), input.name ?? null, flag(input.unit), input.unit ?? null, flag(input.target), input.target ?? null, actor.id, Date.now(), before.version)
    .run();
  if (tres.meta.changes === 0) throw new VersionConflictError("tracker", id, (await requireTracker(db, id)).version);
  await audit(db, actor, "tracker.update", "tracker", id, "Updated tracker", input);
  return getTracker(db, id);
}

export async function deleteTracker(db: D1Database, actor: Actor, id: string, expectedVersion?: number) {
  const t = await requireTracker(db, id);
  checkVersion("tracker", id, t.version, expectedVersion);
  await db.batch([
    db.prepare("DELETE FROM tracker_entries WHERE tracker_id = ?1").bind(id),
    db.prepare("DELETE FROM trackers WHERE id = ?1").bind(id),
  ]);
  await audit(db, actor, "tracker.delete", "tracker", id, 'Deleted tracker "' + t.name + '"');
}

async function bumpTracker(db: D1Database, id: string, actor: Actor, now: number, expectedVersion?: number) {
  const res = await db
    .prepare("UPDATE trackers SET version = version + 1, updated_by = ?2, updated_at = ?3 WHERE id = ?1 AND (?4 IS NULL OR version = ?4)")
    .bind(id, actor.id, now, expectedVersion ?? null)
    .run();
  if (res.meta.changes === 0) throw new VersionConflictError("tracker", id, (await requireTracker(db, id)).version);
}

export async function addEntry(
  db: D1Database,
  actor: Actor,
  trackerId: string,
  input: { value: number; note?: string },
  expectedVersion?: number,
) {
  const t = await requireTracker(db, trackerId);
  await bumpTracker(db, trackerId, actor, Date.now(), expectedVersion);
  const id = crypto.randomUUID();
  const now = Date.now();
  await db
    .prepare("INSERT INTO tracker_entries (id, tracker_id, value, note, recorded_by, recorded_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
    .bind(id, trackerId, input.value, input.note ?? null, actor.id, now)
    .run();
  await audit(db, actor, "tracker.record", "tracker_entry", id, 'Recorded ' + input.value + (t.unit ? " " + t.unit : "") + ' on "' + t.name + '"', { tracker_id: trackerId });
  return getTracker(db, trackerId);
}

export async function deleteEntry(db: D1Database, actor: Actor, trackerId: string, entryId: string, expectedVersion?: number) {
  await requireTracker(db, trackerId);
  await bumpTracker(db, trackerId, actor, Date.now(), expectedVersion);
  const res = await db.prepare("DELETE FROM tracker_entries WHERE id = ?1 AND tracker_id = ?2").bind(entryId, trackerId).run();
  if (res.meta.changes === 0) throw new NotFoundError("entry not found");
  await audit(db, actor, "tracker.entry.delete", "tracker_entry", entryId, "Deleted tracker entry", { tracker_id: trackerId });
  return getTracker(db, trackerId);
}

// ---------------------------------------------------------------------------
// Item & Planner Comments
// ---------------------------------------------------------------------------

export type CommentEntityType = "list_item" | "planner";

interface CommentRow {
  id: string;
  entity_type: CommentEntityType;
  entity_id: string;
  author_type: string;
  author_id: string;
  author_name: string;
  body: string;
  created_at: number;
}

const commentOut = (r: CommentRow) => ({
  id: r.id,
  entity_type: r.entity_type,
  entity_id: r.entity_id,
  author_type: r.author_type,
  author_id: r.author_id,
  author_name: r.author_name,
  body: r.body,
  created_at: iso(r.created_at),
});

async function requireCommentTarget(db: D1Database, entityType: CommentEntityType, entityId: string, listId?: string): Promise<string> {
  if (entityType === "list_item") {
    if (!listId) throw new NotFoundError("list not found");
    const it = await requireItem(db, listId, entityId);
    return it.text;
  }
  const p = await db.prepare("SELECT title FROM planners WHERE id = ?1").bind(entityId).first<{ title: string }>();
  if (!p) throw new NotFoundError("planner not found");
  return p.title;
}

export async function listComments(db: D1Database, entityType: CommentEntityType, entityId: string, listId?: string) {
  await requireCommentTarget(db, entityType, entityId, listId);
  const rows = await db
    .prepare("SELECT * FROM item_comments WHERE entity_type = ?1 AND entity_id = ?2 ORDER BY created_at ASC LIMIT 500")
    .bind(entityType, entityId)
    .all<CommentRow>();
  return (rows.results ?? []).map(commentOut);
}

export async function addComment(
  db: D1Database,
  actor: Actor,
  entityType: CommentEntityType,
  entityId: string,
  body: string,
  listId?: string,
) {
  const label = await requireCommentTarget(db, entityType, entityId, listId);
  const id = crypto.randomUUID();
  const now = Date.now();
  const authorName = actor.name && actor.name.trim().length > 0 ? actor.name.trim() : actor.id;
  await db
    .prepare(
      "INSERT INTO item_comments (id, entity_type, entity_id, author_type, author_id, author_name, body, created_at) " +
        "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
    )
    .bind(id, entityType, entityId, actor.kind, actor.id, authorName, body, now)
    .run();
  await audit(
    db,
    actor,
    "comment.add",
    entityType,
    entityId,
    'Commented on "' + label + '"',
    listId ? { comment_id: id, list_id: listId } : { comment_id: id },
  );
  return commentOut({
    id,
    entity_type: entityType,
    entity_id: entityId,
    author_type: actor.kind,
    author_id: actor.id,
    author_name: authorName,
    body,
    created_at: now,
  });
}

export async function getCommentAuthorId(
  db: D1Database,
  entityType: CommentEntityType,
  entityId: string,
  commentId: string,
): Promise<string | null> {
  const row = await db
    .prepare("SELECT author_id FROM item_comments WHERE id = ?1 AND entity_type = ?2 AND entity_id = ?3")
    .bind(commentId, entityType, entityId)
    .first<{ author_id: string }>();
  return row ? row.author_id : null;
}

export async function deleteComment(
  db: D1Database,
  actor: Actor,
  entityType: CommentEntityType,
  entityId: string,
  commentId: string,
  listId?: string,
) {
  const label = await requireCommentTarget(db, entityType, entityId, listId);
  const res = await db
    .prepare("DELETE FROM item_comments WHERE id = ?1 AND entity_type = ?2 AND entity_id = ?3")
    .bind(commentId, entityType, entityId)
    .run();
  if (res.meta.changes === 0) throw new NotFoundError("comment not found");
  await audit(
    db,
    actor,
    "comment.delete",
    entityType,
    entityId,
    'Deleted comment on "' + label + '"',
    listId ? { comment_id: commentId, list_id: listId } : { comment_id: commentId },
  );
}
