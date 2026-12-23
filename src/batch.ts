// Atomic batch edits: up to 50 list-item and planner changes in one request. Either every operation applies or none does.
import type { AuthenticatedMember } from "./auth";
import { assertOwner } from "./household";
import { batchBody, type BatchOp } from "./schemas";
import { hasScope, type Scope } from "./scopes";
import { readJsonBody, requiredRoleForPlannerPatch } from "./space";
import { DEFAULT_SPACE_ID, getMemberSpaceRoles, spaceRoleSatisfies, type SpaceRole } from "./spaces";
import {
  addItemStmts,
  assertPlannerParent,
  bumpListStmt,
  createPlannerStmts,
  deleteItemStmts,
  deletePlannerStmts,
  InvalidInputError,
  patchItemStmts,
  patchPlannerStmt,
  auditStmt,
  type Actor,
} from "./store";
import { errorResponse, json, methodNotAllowed } from "./util";

interface OpError {
  code: string;
  message: string;
  current_version?: number;
}
interface OpResult {
  index: number;
  op: BatchOp["op"];
  ok: boolean;
  id?: string;
  list_id?: string;
  error?: OpError;
}

class OpRejected extends Error {
  constructor(public readonly detail: OpError) {
    super(detail.message);
  }
}
const reject = (code: string, message: string, extra: Partial<OpError> = {}): never => {
  throw new OpRejected({ code, message, ...extra });
};

interface StoredList {
  id: string;
  space_id: string;
  version: number;
}
interface StoredItem {
  id: string;
  list_id: string;
  text: string;
}
interface StoredPlanner {
  id: string;
  space_id: string;
  title: string;
  version: number;
  owner: string | null;
}

async function loadByIds<T extends { id: string }>(db: D1Database, sql: string, ids: string[]): Promise<Map<string, T>> {
  if (ids.length === 0) return new Map();
  const rows = await db.prepare(sql + " WHERE id IN (SELECT value FROM json_each(?1))").bind(JSON.stringify([...new Set(ids)])).all<T>();
  return new Map((rows.results ?? []).map((r) => [r.id, r]));
}

/**
 * Fails the whole transaction if the row is gone or changed since it was checked: json() raises
 * "malformed JSON" for any other version, which rolls back every statement in the batch.
 */
const versionGuard = (db: D1Database, table: "lists" | "planners", id: string, version: number) =>
  db.prepare("SELECT json(CASE WHEN (SELECT version FROM " + table + " WHERE id = ?1) = ?2 THEN '1' ELSE 'changed' END)").bind(id, version);

/** Handles POST /batch under prefix. Every operation passes the same scope, space-role, and reference checks as its own route. */
export async function handleBatch(
  request: Request,
  env: Env,
  actor: Actor,
  prefix: string,
  url: URL,
  scopes?: readonly Scope[],
  member?: AuthenticatedMember,
): Promise<Response | null> {
  if (url.pathname.replace(/\/+$/, "") !== prefix + "/batch") return null;
  if (request.method.toUpperCase() !== "POST") return methodNotAllowed("POST");
  const b = await readJsonBody(request, batchBody);
  if (!b.ok) return b.response;
  const db = env.DB;
  const ops = b.value.operations;

  const [lists, items, planners, roles, spaces] = await Promise.all([
    loadByIds<StoredList>(db, "SELECT id, space_id, version FROM lists", ops.flatMap((o) => ("list_id" in o ? [o.list_id] : []))),
    loadByIds<StoredItem>(db, "SELECT id, list_id, text FROM list_items", ops.flatMap((o) => ("item_id" in o ? [o.item_id] : []))),
    loadByIds<StoredPlanner>(db, "SELECT id, space_id, title, version, owner FROM planners", ops.flatMap((o) => ("planner_id" in o ? [o.planner_id] : []))),
    member ? getMemberSpaceRoles(db, member) : null,
    loadByIds<{ id: string }>(db, "SELECT id FROM spaces", ops.flatMap((o) => (o.op === "planner.create" ? [o.space_id ?? DEFAULT_SPACE_ID] : []))),
  ]);

  const allow = (scope: Scope, spaceId: string, role: SpaceRole) => {
    if (scopes && !hasScope(scopes, scope)) reject("insufficient_scope", "missing required scope: " + scope);
    if (!roles) return;
    const actual = roles.get(spaceId) ?? null;
    if (actual === null) reject("space_access_denied", "no access to this space");
    if (!spaceRoleSatisfies(actual, role)) reject("insufficient_space_role", "space role '" + role + "' is required");
  };
  const checkVersion = (current: number, expected: number | undefined) => {
    if (expected !== undefined && expected !== current) reject("version_conflict", "expected_version does not match the current version", { current_version: current });
  };

  const knownOwners = new Set<string>();
  const checkOwner = async (owner: string | null | undefined, current: string | null) => {
    if (!owner || knownOwners.has(owner)) return;
    await assertOwner(env, "owner", owner, current);
    if (owner !== current) knownOwners.add(owner);
  };

  const now = Date.now();
  // Guards run first, against the versions read above; later statements bump those versions.
  const guards = new Map<string, D1PreparedStatement>();
  const stmts: D1PreparedStatement[] = [];
  // Nesting is checked against stored rows, so also reject plans used as both parent and child within this batch.
  const parents = new Set<string>();
  const nested = new Set<string>();
  const nest = (parentId: string, childId: string | null) => {
    parents.add(parentId);
    if (childId) nested.add(childId);
    if (nested.has(parentId) || (childId && parents.has(childId))) reject("invalid_request", "trips can only be nested one level deep");
  };

  const plan = async (o: BatchOp): Promise<Omit<OpResult, "index" | "op" | "ok">> => {
    if (o.op === "planner.create") {
      const { op: _op, space_id, ...input } = o;
      const spaceId = space_id ?? DEFAULT_SPACE_ID;
      if (scopes && !hasScope(scopes, "planners:write")) reject("insufficient_scope", "missing required scope: planners:write");
      if (!spaces.has(spaceId)) reject("not_found", "space not found");
      allow("planners:write", spaceId, "edit");
      await checkOwner(input.owner, null);
      if (input.parent_id) {
        await assertPlannerParent(db, spaceId, input.parent_id);
        nest(input.parent_id, null);
      }
      const id = crypto.randomUUID();
      stmts.push(...createPlannerStmts(db, actor, id, spaceId, input, now));
      return { id };
    }
    if (o.op === "planner.update" || o.op === "planner.delete") {
      if (scopes && !hasScope(scopes, "planners:write")) reject("insufficient_scope", "missing required scope: planners:write");
      const p = planners.get(o.planner_id) ?? reject("not_found", "planner not found");
      const { op: _op, planner_id: _id, expected_version, ...patch } = o;
      const fields = o.op === "planner.update" ? patch : null;
      allow("planners:write", p.space_id, fields ? requiredRoleForPlannerPatch(fields) : "edit");
      checkVersion(p.version, expected_version);
      if (fields) {
        if (Object.keys(fields).length === 0) reject("invalid_request", "nothing to update");
        const input = fields as Parameters<typeof patchPlannerStmt>[3];
        await checkOwner(input.owner, p.owner);
        if (input.parent_id) {
          await assertPlannerParent(db, p.space_id, input.parent_id, p.id);
          nest(input.parent_id, p.id);
        }
        stmts.push(patchPlannerStmt(db, actor, p.id, input, now, null), auditStmt(db, actor, "planner.update", "planner", p.id, "Updated plan", input));
        if (!guards.has(p.id)) guards.set(p.id, versionGuard(db, "planners", p.id, p.version));
        p.version += 1;
      } else {
        if (!guards.has(p.id)) guards.set(p.id, versionGuard(db, "planners", p.id, p.version));
        stmts.push(...deletePlannerStmts(db, actor, p.id, p.title));
        planners.delete(p.id);
      }
      return { id: p.id };
    }

    if (scopes && !hasScope(scopes, "lists:write")) reject("insufficient_scope", "missing required scope: lists:write");
    const list = lists.get(o.list_id) ?? reject("not_found", "list not found");
    allow("lists:write", list.space_id, "use");
    checkVersion(list.version, "expected_version" in o ? o.expected_version : undefined);
    const itemOps = (): { id: string; stmts: D1PreparedStatement[] } => {
      if (o.op === "item.create") {
        const { op: _op, list_id: _list, expected_version: _v, ...item } = o;
        const id = crypto.randomUUID();
        return { id, stmts: addItemStmts(db, actor, list.id, id, item, now) };
      }
      const item = items.get(o.item_id);
      if (!item || item.list_id !== list.id) return reject("not_found", "item not found");
      if (o.op === "item.delete") {
        items.delete(item.id);
        return { id: item.id, stmts: deleteItemStmts(db, actor, list.id, item.id, item.text) };
      }
      if (o.op === "item.complete") return { id: item.id, stmts: patchItemStmts(db, actor, list.id, item.id, { checked: o.checked }, item.text, now) };
      const { op: _op, list_id: _list, item_id: _item, expected_version: _v, ...patch } = o;
      if (Object.keys(patch).length === 0) reject("invalid_request", "nothing to update");
      return { id: item.id, stmts: patchItemStmts(db, actor, list.id, item.id, patch, item.text, now) };
    };
    const r = itemOps();
    if (!guards.has(list.id)) guards.set(list.id, versionGuard(db, "lists", list.id, list.version));
    list.version += 1;
    stmts.push(bumpListStmt(db, list.id, actor, now), ...r.stmts);
    return { id: r.id, list_id: list.id };
  };

  const results: OpResult[] = [];
  for (const [index, o] of ops.entries()) {
    try {
      results.push({ index, op: o.op, ok: true, ...(await plan(o)) });
    } catch (e) {
      const error = e instanceof OpRejected ? e.detail : e instanceof InvalidInputError ? { code: "invalid_request", message: e.message } : null;
      if (!error) throw e;
      results.push({ index, op: o.op, ok: false, error });
    }
  }
  if (results.some((r) => !r.ok)) {
    return errorResponse(409, "batch_rejected", "no changes were made because at least one operation was rejected", {}, {
      results: results.map((r) => (r.ok ? { index: r.index, op: r.op, ok: true } : r)),
    });
  }
  try {
    await db.batch([...guards.values(), ...stmts]);
  } catch (e) {
    // The guards and foreign keys only fail when something changed between the checks and the write.
    if (e instanceof Error && /malformed JSON|FOREIGN KEY/i.test(e.message)) {
      return errorResponse(409, "version_conflict", "something changed while the batch was running; no changes were made, so read again and retry");
    }
    throw e;
  }
  return json(200, { applied: true, results });
}
