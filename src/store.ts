// Shared Lists / Planners / Trackers storage and the audit log. All SQL is parameterized.
import { iso } from "./util";

export interface Actor {
  id: string; // peer_a | peer_b | human email
  kind: "bot" | "human" | "system";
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

function checkVersion(entityType: string, id: string, current: number, expected: number | undefined): void {
  if (expected !== undefined && expected !== current) throw new VersionConflictError(entityType, id, current);
}

export async function audit(
  db: D1Database,
  actor: Actor,
  action: string,
  entityType: string | null,
  entityId: string | null,
  summary: string,
  details?: unknown,
): Promise<void> {
  await db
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
    )
    .run();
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

interface ListRow {
  id: string;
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
  created_by: string;
  updated_by: string;
  created_at: number;
  updated_at: number;
}

const listOut = (r: ListRow) => ({
  id: r.id,
  name: r.name,
  archived: r.archived === 1,
  version: r.version,
  created_by: r.created_by,
  updated_by: r.updated_by,
  created_at: iso(r.created_at),
  updated_at: iso(r.updated_at),
});
const itemOut = (r: ItemRow) => ({
  id: r.id,
  list_id: r.list_id,
  text: r.text,
  checked: r.checked === 1,
  position: r.position,
  created_by: r.created_by,
  updated_by: r.updated_by,
  created_at: iso(r.created_at),
  updated_at: iso(r.updated_at),
});

export async function getLists(db: D1Database, includeArchived: boolean) {
  const lists = await db
    .prepare("SELECT * FROM lists WHERE (?1 = 1 OR archived = 0) ORDER BY created_at ASC LIMIT 500")
    .bind(includeArchived ? 1 : 0)
    .all<ListRow>();
  const items = await db.prepare("SELECT * FROM list_items ORDER BY position ASC, created_at ASC LIMIT 10000").all<ItemRow>();
  const byList = new Map<string, ReturnType<typeof itemOut>[]>();
  for (const it of items.results ?? []) {
    const arr = byList.get(it.list_id) ?? [];
    arr.push(itemOut(it));
    byList.set(it.list_id, arr);
  }
  return (lists.results ?? []).map((l) => ({ ...listOut(l), items: byList.get(l.id) ?? [] }));
}

export async function getList(db: D1Database, id: string) {
  const l = await db.prepare("SELECT * FROM lists WHERE id = ?1").bind(id).first<ListRow>();
  if (!l) throw new NotFoundError("list not found");
  const items = await db
    .prepare("SELECT * FROM list_items WHERE list_id = ?1 ORDER BY position ASC, created_at ASC LIMIT 5000")
    .bind(id)
    .all<ItemRow>();
  return { ...listOut(l), items: (items.results ?? []).map(itemOut) };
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
async function bumpList(db: D1Database, id: string, actor: Actor, now: number, expectedVersion?: number) {
  const res = await db
    .prepare("UPDATE lists SET version = version + 1, updated_by = ?2, updated_at = ?3 WHERE id = ?1 AND (?4 IS NULL OR version = ?4)")
    .bind(id, actor.id, now, expectedVersion ?? null)
    .run();
  if (res.meta.changes === 0) throw new VersionConflictError("list", id, (await requireList(db, id)).version);
}

export async function createList(db: D1Database, actor: Actor, name: string) {
  const id = crypto.randomUUID();
  const now = Date.now();
  await db
    .prepare("INSERT INTO lists (id, name, created_by, updated_by, created_at, updated_at) VALUES (?1, ?2, ?3, ?3, ?4, ?4)")
    .bind(id, name, actor.id, now)
    .run();
  await audit(db, actor, "list.create", "list", id, 'Created list "' + name + '"');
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
    db.prepare("DELETE FROM list_items WHERE list_id = ?1").bind(id),
    db.prepare("DELETE FROM lists WHERE id = ?1").bind(id),
  ]);
  await audit(db, actor, "list.delete", "list", id, 'Deleted list "' + l.name + '"');
}

export async function addItem(db: D1Database, actor: Actor, listId: string, text: string, expectedVersion?: number) {
  await requireList(db, listId);
  const id = crypto.randomUUID();
  const now = Date.now();
  await bumpList(db, listId, actor, now, expectedVersion);
  await db
    .prepare(
      "INSERT INTO list_items (id, list_id, text, position, created_by, updated_by, created_at, updated_at) " +
        "VALUES (?1, ?2, ?3, (SELECT COALESCE(MAX(position), 0) + 1 FROM list_items WHERE list_id = ?2), ?4, ?4, ?5, ?5)",
    )
    .bind(id, listId, text, actor.id, now)
    .run();
  await audit(db, actor, "list.item.add", "list_item", id, 'Added "' + text + '"', { list_id: listId });
  return getList(db, listId);
}

export async function patchItem(
  db: D1Database,
  actor: Actor,
  listId: string,
  itemId: string,
  patch: { text?: string; checked?: boolean },
  expectedVersion?: number,
) {
  const before = await requireItem(db, listId, itemId);
  const now = Date.now();
  await bumpList(db, listId, actor, now, expectedVersion);
  await db
    .prepare(
      "UPDATE list_items SET text = COALESCE(?3, text), checked = COALESCE(?4, checked), updated_by = ?5, updated_at = ?6 WHERE id = ?1 AND list_id = ?2",
    )
    .bind(itemId, listId, patch.text ?? null, patch.checked === undefined ? null : patch.checked ? 1 : 0, actor.id, now)
    .run();
  const action = patch.checked === undefined ? "list.item.update" : patch.checked ? "list.item.check" : "list.item.uncheck";
  await audit(db, actor, action, "list_item", itemId, 'Updated "' + (patch.text ?? before.text) + '"', { list_id: listId });
  return getList(db, listId);
}

export async function deleteItem(db: D1Database, actor: Actor, listId: string, itemId: string, expectedVersion?: number) {
  const it = await requireItem(db, listId, itemId);
  const now = Date.now();
  await bumpList(db, listId, actor, now, expectedVersion);
  await db.prepare("DELETE FROM list_items WHERE id = ?1 AND list_id = ?2").bind(itemId, listId).run();
  await audit(db, actor, "list.item.delete", "list_item", itemId, 'Removed "' + it.text + '"', { list_id: listId });
  return getList(db, listId);
}

// ---------------------------------------------------------------------------
// Planners
// ---------------------------------------------------------------------------

interface PlannerRow {
  id: string;
  title: string;
  notes: string | null;
  starts_at: string | null;
  ends_at: string | null;
  location: string | null;
  status: string;
  version: number;
  created_by: string;
  updated_by: string;
  created_at: number;
  updated_at: number;
}
const plannerOut = (r: PlannerRow) => ({
  ...r,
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
}

export async function getPlanners(db: D1Database) {
  const rows = await db
    .prepare("SELECT * FROM planners ORDER BY (starts_at IS NULL) ASC, starts_at ASC, created_at ASC LIMIT 1000")
    .all<PlannerRow>();
  return (rows.results ?? []).map(plannerOut);
}

export async function getPlanner(db: D1Database, id: string) {
  const r = await db.prepare("SELECT * FROM planners WHERE id = ?1").bind(id).first<PlannerRow>();
  if (!r) throw new NotFoundError("planner not found");
  return plannerOut(r);
}

export async function createPlanner(db: D1Database, actor: Actor, input: PlannerInput & { title: string }) {
  const id = crypto.randomUUID();
  const now = Date.now();
  await db
    .prepare(
      "INSERT INTO planners (id, title, notes, starts_at, ends_at, location, status, created_by, updated_by, created_at, updated_at) " +
        "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, ?9, ?9)",
    )
    .bind(id, input.title, input.notes ?? null, input.starts_at ?? null, input.ends_at ?? null, input.location ?? null, input.status ?? "proposed", actor.id, now)
    .run();
  await audit(db, actor, "planner.create", "planner", id, 'Created plan "' + input.title + '"');
  return getPlanner(db, id);
}

export async function patchPlanner(db: D1Database, actor: Actor, id: string, input: PlannerInput, expectedVersion?: number) {
  const before = await getPlanner(db, id);
  checkVersion("planner", id, before.version, expectedVersion);
  const now = Date.now();
  // Each field has a "set" flag so explicit null clears nullable fields while omitted fields stay unchanged.
  const flag = (v: unknown) => (v === undefined ? 0 : 1);
  const pres = await db
    .prepare(
      "UPDATE planners SET title = CASE WHEN ?2 = 1 THEN ?3 ELSE title END, " +
        "notes = CASE WHEN ?4 = 1 THEN ?5 ELSE notes END, " +
        "starts_at = CASE WHEN ?6 = 1 THEN ?7 ELSE starts_at END, " +
        "ends_at = CASE WHEN ?8 = 1 THEN ?9 ELSE ends_at END, " +
        "location = CASE WHEN ?10 = 1 THEN ?11 ELSE location END, " +
        "status = CASE WHEN ?12 = 1 THEN ?13 ELSE status END, " +
        "version = version + 1, updated_by = ?14, updated_at = ?15 WHERE id = ?1 AND version = ?16",
    )
    .bind(
      id,
      flag(input.title), input.title ?? null,
      flag(input.notes), input.notes ?? null,
      flag(input.starts_at), input.starts_at ?? null,
      flag(input.ends_at), input.ends_at ?? null,
      flag(input.location), input.location ?? null,
      flag(input.status), input.status ?? null,
      actor.id, now, before.version,
    )
    .run();
  if (pres.meta.changes === 0) throw new VersionConflictError("planner", id, (await getPlanner(db, id)).version);
  await audit(db, actor, "planner.update", "planner", id, "Updated plan", input);
  return getPlanner(db, id);
}

export async function deletePlanner(db: D1Database, actor: Actor, id: string, expectedVersion?: number) {
  const p = await getPlanner(db, id);
  checkVersion("planner", id, p.version, expectedVersion);
  await db.prepare("DELETE FROM planners WHERE id = ?1").bind(id).run();
  await audit(db, actor, "planner.delete", "planner", id, 'Deleted plan "' + p.title + '"');
}

// ---------------------------------------------------------------------------
// Trackers
// ---------------------------------------------------------------------------

interface TrackerRow {
  id: string;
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

export async function getTrackers(db: D1Database) {
  const rows = await db.prepare("SELECT * FROM trackers ORDER BY created_at ASC LIMIT 500").all<TrackerRow>();
  const stats = await db
    .prepare(
      "SELECT tracker_id, COUNT(*) AS n, COALESCE(SUM(value), 0) AS total, MAX(recorded_at) AS last_at FROM tracker_entries GROUP BY tracker_id",
    )
    .all<{ tracker_id: string; n: number; total: number; last_at: number | null }>();
  const byId = new Map((stats.results ?? []).map((s) => [s.tracker_id, s]));
  return (rows.results ?? []).map((t) => {
    const s = byId.get(t.id);
    return { ...trackerOut(t), entry_count: s?.n ?? 0, total: s?.total ?? 0, last_recorded_at: iso(s?.last_at ?? null) };
  });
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

export async function createTracker(db: D1Database, actor: Actor, input: { name: string; unit?: string; target?: number }) {
  const id = crypto.randomUUID();
  const now = Date.now();
  await db
    .prepare("INSERT INTO trackers (id, name, unit, target, created_by, updated_by, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?6, ?6)")
    .bind(id, input.name, input.unit ?? null, input.target ?? null, actor.id, now)
    .run();
  await audit(db, actor, "tracker.create", "tracker", id, 'Created tracker "' + input.name + '"');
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
  const flag = (v: unknown) => (v === undefined ? 0 : 1);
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
