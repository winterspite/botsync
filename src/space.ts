// Shared-space CRUD routes for Lists, Planners, Trackers and the activity log.
// Used by both the Access-protected UI (/api/...) and the bot API (/api/bot/...).
import type { z } from "zod";
import type { AuthenticatedMember } from "./auth";
import { requireScope, type Scope } from "./scopes";
import {
  DEFAULT_SPACE_ID,
  getMemberSpaceRole,
  getMemberSpaceRoles,
  requireSpaceRole,
  spaceExists,
  type SpaceRole,
} from "./spaces";
import { withConflicts } from "./calendar";
import { assertOwner } from "./household";
import * as store from "./store";
import type { Actor, SpaceFilter } from "./store";
import { errorResponse, json, methodNotAllowed, parseLimit, readBodyLimited, UUID_RE } from "./util";
import {
  commentCreateBody,
  entryCreateBody,
  formatIssues,
  itemCreateBody,
  itemPatchBody,
  listCreateBody,
  listPatchBody,
  plannerCreateBody,
  plannerPatchBody,
  spaceIdSchema,
  trackerCreateBody,
  trackerPatchBody,
} from "./schemas";

export const MAX_WRITE_BYTES = 32 * 1024;

type Parsed<T> = { ok: true; value: T } | { ok: false; response: Response };

function isJson(request: Request): boolean {
  const ct = request.headers.get("Content-Type");
  return !!ct && ct.split(";")[0]?.trim().toLowerCase() === "application/json";
}

/** Reads and validates a JSON body. When optional, an empty body is treated as {}. */
export async function readJsonBody<T>(request: Request, schema: z.ZodType<T>, optional = false): Promise<Parsed<T>> {
  const body = await readBodyLimited(request, MAX_WRITE_BYTES);
  if (!body.ok) {
    return {
      ok: false,
      response:
        body.reason === "too_large"
          ? errorResponse(413, "payload_too_large", "request body exceeds " + MAX_WRITE_BYTES + " bytes")
          : errorResponse(400, "invalid_encoding", "request body must be valid UTF-8"),
    };
  }
  if (optional && body.text.trim() === "") {
    const r = schema.safeParse({});
    if (r.success) return { ok: true, value: r.data };
  }
  if (!isJson(request)) {
    return { ok: false, response: errorResponse(415, "unsupported_media_type", "Content-Type must be application/json") };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(body.text);
  } catch {
    return { ok: false, response: errorResponse(400, "invalid_json", "request body is not valid JSON") };
  }
  const r = schema.safeParse(raw);
  if (!r.success) {
    return { ok: false, response: errorResponse(400, "invalid_request", "request failed validation", {}, formatIssues(r.error)) };
  }
  return { ok: true, value: r.data };
}

/** Reads the optional expected_version query parameter used by DELETE routes. */
function expectedVersionFromQuery(url: URL): { ok: true; value: number | undefined } | { ok: false; response: Response } {
  const raw = url.searchParams.get("expected_version");
  if (raw === null) return { ok: true, value: undefined };
  if (!/^\d{1,9}$/.test(raw) || Number(raw) < 1) {
    return { ok: false, response: errorResponse(400, "invalid_request", "expected_version must be a positive integer") };
  }
  return { ok: true, value: Number(raw) };
}

/** Resolves optional ?space_id= query filter + bot member space isolation for collection GET endpoints. */
export async function resolveCollectionFilter(
  db: D1Database,
  url: URL,
  member: AuthenticatedMember | undefined,
): Promise<{ ok: true; filter: SpaceFilter } | { ok: false; response: Response }> {
  const rawSpace = url.searchParams.get("space_id");
  let spaceId: string | undefined;
  if (rawSpace !== null && rawSpace !== "") {
    const parsed = spaceIdSchema.safeParse(rawSpace);
    if (!parsed.success) {
      return { ok: false, response: errorResponse(400, "invalid_request", "invalid space_id query parameter") };
    }
    spaceId = parsed.data;
  }

  if (!member) {
    return { ok: true, filter: spaceId ? { spaceId } : {} };
  }

  if (spaceId) {
    const denied = await requireSpaceRole(db, member, spaceId, "view");
    if (denied) return { ok: false, response: denied };
    return { ok: true, filter: { spaceId } };
  }

  const roles = await getMemberSpaceRoles(db, member);
  return { ok: true, filter: { allowedSpaceIds: [...roles.keys()] } };
}

/** Validates target space exists and bot member has required role (edit) when creating a resource. */
export async function checkCreateInSpace(
  db: D1Database,
  member: AuthenticatedMember | undefined,
  requestedSpaceId: string | undefined,
  role: SpaceRole = "edit",
): Promise<{ ok: true; spaceId: string } | { ok: false; response: Response }> {
  const spaceId = requestedSpaceId ?? DEFAULT_SPACE_ID;
  if (!(await spaceExists(db, spaceId))) {
    return { ok: false, response: errorResponse(404, "not_found", "space not found") };
  }
  const denied = await requireSpaceRole(db, member, spaceId, role);
  if (denied) return { ok: false, response: denied };
  return { ok: true, spaceId };
}

export function requiredRoleForPlannerPatch(patch: {
  title?: unknown;
  starts_at?: unknown;
  ends_at?: unknown;
  location?: unknown;
  parent_id?: unknown;
}): SpaceRole {
  // 'use' role can RSVP (status), claim or assign (owner), and update notes; renaming, rescheduling, and nesting require 'edit'.
  if (
    patch.title !== undefined ||
    patch.starts_at !== undefined ||
    patch.ends_at !== undefined ||
    patch.location !== undefined ||
    patch.parent_id !== undefined
  ) {
    return "edit";
  }
  return "use";
}

/**
 * Handles shared-space routes under prefix ("/api" or "/api/bot").
 * When scopes / member are provided (bot API), enforces BOTH token scopes AND per-space roles.
 * Returns null when the path is not a shared-space route.
 */
export async function handleSpace(
  request: Request,
  env: Env,
  actor: Actor,
  prefix: string,
  url: URL,
  scopes?: readonly Scope[],
  member?: AuthenticatedMember,
): Promise<Response | null> {
  if (!url.pathname.startsWith(prefix + "/")) return null;
  const rest = url.pathname.slice(prefix.length).replace(/\/+$/, "");
  const seg = rest.split("/").filter((s) => s.length > 0);
  const method = request.method.toUpperCase();
  const db = env.DB;
  const isId = (s: string | undefined): s is string => !!s && UUID_RE.test(s);

  // ---- activity ----
  if (seg[0] === "activity" && seg.length === 1) {
    if (method !== "GET") return methodNotAllowed("GET");
    // Activity log summarizes lists, planners, trackers, and messages across the room;
    // require full resource read scopes AND access to all spaces so space-scoped bots cannot read other spaces' summaries.
    for (const req of ["lists:read", "planners:read", "trackers:read"] as const) {
      const denied = requireScope(scopes, req);
      if (denied) return denied;
    }
    if (member) {
      const [roles, allSpaces] = await Promise.all([
        getMemberSpaceRoles(db, member),
        db.prepare("SELECT id FROM spaces").all<{ id: string }>(),
      ]);
      for (const sp of allSpaces.results ?? []) {
        if (!roles.has(sp.id)) {
          return errorResponse(403, "space_access_denied", "activity log requires access to all spaces");
        }
      }
    }
    const limit = parseLimit(url.searchParams.get("limit"), 50, 200);
    if (limit === null) return errorResponse(400, "invalid_request", "limit must be 1-200");
    let before: number | null = null;
    const b = url.searchParams.get("before");
    if (b !== null) {
      if (!/^\d{1,15}$/.test(b)) return errorResponse(400, "invalid_request", "before must be a positive integer");
      before = Number(b);
    }
    const actorFilter = url.searchParams.get("actor");
    if (actorFilter !== null && (actorFilter.length > 254 || !/^[\w.@+-]+$/.test(actorFilter))) {
      return errorResponse(400, "invalid_request", "actor is invalid");
    }
    return json(200, await store.listActivity(db, limit, before, actorFilter));
  }

  // ---- lists ----
  if (seg[0] === "lists") {
    if (seg.length === 1) {
      if (method === "GET") {
        const denied = requireScope(scopes, "lists:read");
        if (denied) return denied;
        const cf = await resolveCollectionFilter(db, url, member);
        if (!cf.ok) return cf.response;
        const includeArchived = url.searchParams.get("include_archived") === "true";
        return json(200, { lists: await store.getLists(db, includeArchived, cf.filter) });
      }
      if (method === "POST") {
        const denied = requireScope(scopes, "lists:write");
        if (denied) return denied;
        const b = await readJsonBody(request, listCreateBody);
        if (!b.ok) return b.response;
        const sc = await checkCreateInSpace(db, member, b.value.space_id);
        if (!sc.ok) return sc.response;
        return json(201, { list: await store.createList(db, actor, b.value.name, sc.spaceId) });
      }
      return methodNotAllowed("GET, POST");
    }
    if (!isId(seg[1])) return errorResponse(404, "not_found", "not found");
    const id = seg[1];
    if (seg.length === 2) {
      if (method === "GET") {
        const denied = requireScope(scopes, "lists:read");
        if (denied) return denied;
        const spaceId = await store.getListSpaceId(db, id);
        const sDenied = await requireSpaceRole(db, member, spaceId, "view");
        if (sDenied) return sDenied;
        return json(200, { list: await store.getList(db, id) });
      }
      if (method === "PATCH") {
        const denied = requireScope(scopes, "lists:write");
        if (denied) return denied;
        const spaceId = await store.getListSpaceId(db, id);
        const sDenied = await requireSpaceRole(db, member, spaceId, "edit");
        if (sDenied) return sDenied;
        const b = await readJsonBody(request, listPatchBody);
        if (!b.ok) return b.response;
        const { expected_version, ...patch } = b.value;
        return json(200, { list: await store.patchList(db, actor, id, patch, expected_version) });
      }
      if (method === "DELETE") {
        const denied = requireScope(scopes, "lists:write");
        if (denied) return denied;
        const spaceId = await store.getListSpaceId(db, id);
        const sDenied = await requireSpaceRole(db, member, spaceId, "edit");
        if (sDenied) return sDenied;
        const ev = expectedVersionFromQuery(url);
        if (!ev.ok) return ev.response;
        await store.deleteList(db, actor, id, ev.value);
        return json(200, { deleted: true, id });
      }
      return methodNotAllowed("GET, PATCH, DELETE");
    }
    if (seg[2] === "items") {
      if (seg.length === 3) {
        if (method !== "POST") return methodNotAllowed("POST");
        const denied = requireScope(scopes, "lists:write");
        if (denied) return denied;
        const spaceId = await store.getListSpaceId(db, id);
        const sDenied = await requireSpaceRole(db, member, spaceId, "use");
        if (sDenied) return sDenied;
        const b = await readJsonBody(request, itemCreateBody);
        if (!b.ok) return b.response;
        const { expected_version, ...item } = b.value;
        const itemId = crypto.randomUUID();
        return json(201, { list: await store.addItem(db, actor, id, item, expected_version, itemId), item_id: itemId });
      }
      if (seg.length === 4 && isId(seg[3])) {
        const itemId = seg[3];
        if (method === "PATCH") {
          const denied = requireScope(scopes, "lists:write");
          if (denied) return denied;
          const spaceId = await store.getListSpaceId(db, id);
          const sDenied = await requireSpaceRole(db, member, spaceId, "use");
          if (sDenied) return sDenied;
          const b = await readJsonBody(request, itemPatchBody);
          if (!b.ok) return b.response;
          const { expected_version, ...patch } = b.value;
          return json(200, { list: await store.patchItem(db, actor, id, itemId, patch, expected_version) });
        }
        if (method === "DELETE") {
          const denied = requireScope(scopes, "lists:write");
          if (denied) return denied;
          const spaceId = await store.getListSpaceId(db, id);
          const sDenied = await requireSpaceRole(db, member, spaceId, "use");
          if (sDenied) return sDenied;
          const ev = expectedVersionFromQuery(url);
          if (!ev.ok) return ev.response;
          return json(200, { list: await store.deleteItem(db, actor, id, itemId, ev.value) });
        }
        return methodNotAllowed("PATCH, DELETE");
      }
      if (seg.length >= 5 && isId(seg[3]) && seg[4] === "comments") {
        const itemId = seg[3];
        if (seg.length === 5) {
          if (method === "GET") {
            const denied = requireScope(scopes, "lists:read");
            if (denied) return denied;
            const spaceId = await store.getListSpaceId(db, id);
            const sDenied = await requireSpaceRole(db, member, spaceId, "view");
            if (sDenied) return sDenied;
            return json(200, { comments: await store.listComments(db, "list_item", itemId, id) });
          }
          if (method === "POST") {
            const denied = requireScope(scopes, "lists:write");
            if (denied) return denied;
            const spaceId = await store.getListSpaceId(db, id);
            const sDenied = await requireSpaceRole(db, member, spaceId, "use");
            if (sDenied) return sDenied;
            const b = await readJsonBody(request, commentCreateBody);
            if (!b.ok) return b.response;
            return json(201, { comment: await store.addComment(db, actor, "list_item", itemId, b.value.body, id) });
          }
          return methodNotAllowed("GET, POST");
        }
        if (seg.length === 6 && isId(seg[5])) {
          if (method !== "DELETE") return methodNotAllowed("DELETE");
          const denied = requireScope(scopes, "lists:write");
          if (denied) return denied;
          const spaceId = await store.getListSpaceId(db, id);
          const sDenied = await requireSpaceRole(db, member, spaceId, "use");
          if (sDenied) return sDenied;
          if (member) {
            const role = await getMemberSpaceRole(db, member, spaceId);
            if (role !== "edit") {
              const authorId = await store.getCommentAuthorId(db, "list_item", itemId, seg[5]);
              if (authorId !== null && authorId !== member.id) {
                return errorResponse(403, "insufficient_space_role", "space role 'use' can only delete own comments");
              }
            }
          }
          await store.deleteComment(db, actor, "list_item", itemId, seg[5], id);
          return json(200, { deleted: true, id: seg[5] });
        }
      }
    }
    return errorResponse(404, "not_found", "not found");
  }

  // ---- planners ----
  if (seg[0] === "planners") {
    if (seg.length === 1) {
      if (method === "GET") {
        const denied = requireScope(scopes, "planners:read");
        if (denied) return denied;
        const cf = await resolveCollectionFilter(db, url, member);
        if (!cf.ok) return cf.response;
        return json(200, { planners: await withConflicts(env, await store.getPlanners(db, cf.filter), member) });
      }
      if (method === "POST") {
        const denied = requireScope(scopes, "planners:write");
        if (denied) return denied;
        const b = await readJsonBody(request, plannerCreateBody);
        if (!b.ok) return b.response;
        const sc = await checkCreateInSpace(db, member, b.value.space_id);
        if (!sc.ok) return sc.response;
        await assertOwner(env, "owner", b.value.owner);
        const created = await store.createPlanner(db, actor, { ...b.value, space_id: sc.spaceId });
        return json(201, { planner: (await withConflicts(env, [created], member))[0] });
      }
      return methodNotAllowed("GET, POST");
    }
    if (!isId(seg[1])) return errorResponse(404, "not_found", "not found");
    const id = seg[1];
    if (seg.length === 2) {
      if (method === "GET") {
        const denied = requireScope(scopes, "planners:read");
        if (denied) return denied;
        const spaceId = await store.getPlannerSpaceId(db, id);
        const sDenied = await requireSpaceRole(db, member, spaceId, "view");
        if (sDenied) return sDenied;
        return json(200, { planner: (await withConflicts(env, [await store.getPlanner(db, id)], member))[0] });
      }
      if (method === "PATCH") {
        const denied = requireScope(scopes, "planners:write");
        if (denied) return denied;
        const spaceId = await store.getPlannerSpaceId(db, id);
        const b = await readJsonBody(request, plannerPatchBody);
        if (!b.ok) return b.response;
        const { expected_version, ...patch } = b.value;
        const reqRole = requiredRoleForPlannerPatch(patch);
        const sDenied = await requireSpaceRole(db, member, spaceId, reqRole);
        if (sDenied) return sDenied;
        if (patch.owner) await assertOwner(env, "owner", patch.owner, (await store.getPlanner(db, id)).owner);
        const updated = await store.patchPlanner(db, actor, id, patch, expected_version);
        return json(200, { planner: (await withConflicts(env, [updated], member))[0] });
      }
      if (method === "DELETE") {
        const denied = requireScope(scopes, "planners:write");
        if (denied) return denied;
        const spaceId = await store.getPlannerSpaceId(db, id);
        const sDenied = await requireSpaceRole(db, member, spaceId, "edit");
        if (sDenied) return sDenied;
        const ev = expectedVersionFromQuery(url);
        if (!ev.ok) return ev.response;
        await store.deletePlanner(db, actor, id, ev.value);
        return json(200, { deleted: true, id });
      }
      return methodNotAllowed("GET, PATCH, DELETE");
    }
    if (seg[2] === "comments") {
      if (seg.length === 3) {
        if (method === "GET") {
          const denied = requireScope(scopes, "planners:read");
          if (denied) return denied;
          const spaceId = await store.getPlannerSpaceId(db, id);
          const sDenied = await requireSpaceRole(db, member, spaceId, "view");
          if (sDenied) return sDenied;
          return json(200, { comments: await store.listComments(db, "planner", id) });
        }
        if (method === "POST") {
          const denied = requireScope(scopes, "planners:write");
          if (denied) return denied;
          const spaceId = await store.getPlannerSpaceId(db, id);
          const sDenied = await requireSpaceRole(db, member, spaceId, "use");
          if (sDenied) return sDenied;
          const b = await readJsonBody(request, commentCreateBody);
          if (!b.ok) return b.response;
          return json(201, { comment: await store.addComment(db, actor, "planner", id, b.value.body) });
        }
        return methodNotAllowed("GET, POST");
      }
      if (seg.length === 4 && isId(seg[3])) {
        if (method !== "DELETE") return methodNotAllowed("DELETE");
        const denied = requireScope(scopes, "planners:write");
        if (denied) return denied;
        const spaceId = await store.getPlannerSpaceId(db, id);
        const sDenied = await requireSpaceRole(db, member, spaceId, "use");
        if (sDenied) return sDenied;
        if (member) {
          const role = await getMemberSpaceRole(db, member, spaceId);
          if (role !== "edit") {
            const authorId = await store.getCommentAuthorId(db, "planner", id, seg[3]);
            if (authorId !== null && authorId !== member.id) {
              return errorResponse(403, "insufficient_space_role", "space role 'use' can only delete own comments");
            }
          }
        }
        await store.deleteComment(db, actor, "planner", id, seg[3]);
        return json(200, { deleted: true, id: seg[3] });
      }
    }
    return errorResponse(404, "not_found", "not found");
  }

  // ---- trackers ----
  if (seg[0] === "trackers") {
    if (seg.length === 1) {
      if (method === "GET") {
        const denied = requireScope(scopes, "trackers:read");
        if (denied) return denied;
        const cf = await resolveCollectionFilter(db, url, member);
        if (!cf.ok) return cf.response;
        return json(200, { trackers: await store.getTrackers(db, cf.filter) });
      }
      if (method === "POST") {
        const denied = requireScope(scopes, "trackers:write");
        if (denied) return denied;
        const b = await readJsonBody(request, trackerCreateBody);
        if (!b.ok) return b.response;
        const sc = await checkCreateInSpace(db, member, b.value.space_id);
        if (!sc.ok) return sc.response;
        return json(201, { tracker: await store.createTracker(db, actor, { ...b.value, space_id: sc.spaceId }) });
      }
      return methodNotAllowed("GET, POST");
    }
    if (!isId(seg[1])) return errorResponse(404, "not_found", "not found");
    const id = seg[1];
    if (seg.length === 2) {
      if (method === "GET") {
        const denied = requireScope(scopes, "trackers:read");
        if (denied) return denied;
        const spaceId = await store.getTrackerSpaceId(db, id);
        const sDenied = await requireSpaceRole(db, member, spaceId, "view");
        if (sDenied) return sDenied;
        return json(200, { tracker: await store.getTracker(db, id) });
      }
      if (method === "PATCH") {
        const denied = requireScope(scopes, "trackers:write");
        if (denied) return denied;
        const spaceId = await store.getTrackerSpaceId(db, id);
        const sDenied = await requireSpaceRole(db, member, spaceId, "edit");
        if (sDenied) return sDenied;
        const b = await readJsonBody(request, trackerPatchBody);
        if (!b.ok) return b.response;
        const { expected_version, ...patch } = b.value;
        return json(200, { tracker: await store.patchTracker(db, actor, id, patch, expected_version) });
      }
      if (method === "DELETE") {
        const denied = requireScope(scopes, "trackers:write");
        if (denied) return denied;
        const spaceId = await store.getTrackerSpaceId(db, id);
        const sDenied = await requireSpaceRole(db, member, spaceId, "edit");
        if (sDenied) return sDenied;
        const ev = expectedVersionFromQuery(url);
        if (!ev.ok) return ev.response;
        await store.deleteTracker(db, actor, id, ev.value);
        return json(200, { deleted: true, id });
      }
      return methodNotAllowed("GET, PATCH, DELETE");
    }
    if (seg[2] === "entries") {
      if (seg.length === 3) {
        if (method !== "POST") return methodNotAllowed("POST");
        const denied = requireScope(scopes, "trackers:write");
        if (denied) return denied;
        const spaceId = await store.getTrackerSpaceId(db, id);
        const sDenied = await requireSpaceRole(db, member, spaceId, "use");
        if (sDenied) return sDenied;
        const b = await readJsonBody(request, entryCreateBody);
        if (!b.ok) return b.response;
        const { expected_version, ...entry } = b.value;
        return json(201, { tracker: await store.addEntry(db, actor, id, entry, expected_version) });
      }
      if (seg.length === 4 && isId(seg[3])) {
        if (method !== "DELETE") return methodNotAllowed("DELETE");
        const denied = requireScope(scopes, "trackers:write");
        if (denied) return denied;
        const spaceId = await store.getTrackerSpaceId(db, id);
        const sDenied = await requireSpaceRole(db, member, spaceId, "use");
        if (sDenied) return sDenied;
        const ev = expectedVersionFromQuery(url);
        if (!ev.ok) return ev.response;
        return json(200, { tracker: await store.deleteEntry(db, actor, id, seg[3], ev.value) });
      }
    }
    return errorResponse(404, "not_found", "not found");
  }

  return null;
}
