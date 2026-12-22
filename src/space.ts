// Shared-space CRUD routes for Lists, Planners, Trackers and the activity log.
// Used by both the Access-protected UI (/api/...) and the bot API (/api/bot/...).
import type { z } from "zod";
import { requireScope, type Scope } from "./scopes";
import * as store from "./store";
import type { Actor } from "./store";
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

/**
 * Handles shared-space routes under prefix ("/api" or "/api/bot").
 * When scopes is provided (bot API), enforces per-resource read/write scopes.
 * Returns null when the path is not a shared-space route.
 */
export async function handleSpace(
  request: Request,
  env: Env,
  actor: Actor,
  prefix: string,
  url: URL,
  scopes?: readonly Scope[],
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
    // require full resource read scopes so restricted guests cannot read private summaries.
    for (const req of ["lists:read", "planners:read", "trackers:read"] as const) {
      const denied = requireScope(scopes, req);
      if (denied) return denied;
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
        const inc = url.searchParams.get("include_archived") === "1";
        return json(200, { lists: await store.getLists(db, inc) });
      }
      if (method === "POST") {
        const denied = requireScope(scopes, "lists:write");
        if (denied) return denied;
        const b = await readJsonBody(request, listCreateBody);
        if (!b.ok) return b.response;
        return json(201, { list: await store.createList(db, actor, b.value.name) });
      }
      return methodNotAllowed("GET, POST");
    }
    if (!isId(seg[1])) return errorResponse(404, "not_found", "not found");
    const listId = seg[1];
    if (seg.length === 2) {
      if (method === "GET") {
        const denied = requireScope(scopes, "lists:read");
        if (denied) return denied;
        return json(200, { list: await store.getList(db, listId) });
      }
      if (method === "PATCH") {
        const denied = requireScope(scopes, "lists:write");
        if (denied) return denied;
        const b = await readJsonBody(request, listPatchBody);
        if (!b.ok) return b.response;
        const { expected_version, ...patch } = b.value;
        return json(200, { list: await store.patchList(db, actor, listId, patch, expected_version) });
      }
      if (method === "DELETE") {
        const denied = requireScope(scopes, "lists:write");
        if (denied) return denied;
        const ev = expectedVersionFromQuery(url);
        if (!ev.ok) return ev.response;
        await store.deleteList(db, actor, listId, ev.value);
        return json(200, { deleted: true, id: listId });
      }
      return methodNotAllowed("GET, PATCH, DELETE");
    }
    if (seg[2] === "items") {
      if (seg.length === 3) {
        if (method !== "POST") return methodNotAllowed("POST");
        const denied = requireScope(scopes, "lists:write");
        if (denied) return denied;
        const b = await readJsonBody(request, itemCreateBody);
        if (!b.ok) return b.response;
        const { expected_version, ...item } = b.value;
        return json(201, { list: await store.addItem(db, actor, listId, item, expected_version) });
      }
      if (seg.length === 4 && isId(seg[3])) {
        const itemId = seg[3];
        if (method === "PATCH") {
          const denied = requireScope(scopes, "lists:write");
          if (denied) return denied;
          const b = await readJsonBody(request, itemPatchBody);
          if (!b.ok) return b.response;
          const { expected_version, ...patch } = b.value;
          return json(200, { list: await store.patchItem(db, actor, listId, itemId, patch, expected_version) });
        }
        if (method === "DELETE") {
          const denied = requireScope(scopes, "lists:write");
          if (denied) return denied;
          const ev = expectedVersionFromQuery(url);
          if (!ev.ok) return ev.response;
          return json(200, { list: await store.deleteItem(db, actor, listId, itemId, ev.value) });
        }
        return methodNotAllowed("PATCH, DELETE");
      }
      if (seg.length >= 5 && isId(seg[3]) && seg[4] === "comments") {
        const itemId = seg[3];
        if (seg.length === 5) {
          if (method === "GET") {
            const denied = requireScope(scopes, "lists:read");
            if (denied) return denied;
            return json(200, { comments: await store.listComments(db, "list_item", itemId, listId) });
          }
          if (method === "POST") {
            const denied = requireScope(scopes, "lists:write");
            if (denied) return denied;
            const b = await readJsonBody(request, commentCreateBody);
            if (!b.ok) return b.response;
            return json(201, { comment: await store.addComment(db, actor, "list_item", itemId, b.value.body, listId) });
          }
          return methodNotAllowed("GET, POST");
        }
        if (seg.length === 6 && isId(seg[5])) {
          if (method !== "DELETE") return methodNotAllowed("DELETE");
          const denied = requireScope(scopes, "lists:write");
          if (denied) return denied;
          await store.deleteComment(db, actor, "list_item", itemId, seg[5], listId);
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
        return json(200, { planners: await store.getPlanners(db) });
      }
      if (method === "POST") {
        const denied = requireScope(scopes, "planners:write");
        if (denied) return denied;
        const b = await readJsonBody(request, plannerCreateBody);
        if (!b.ok) return b.response;
        return json(201, { planner: await store.createPlanner(db, actor, b.value) });
      }
      return methodNotAllowed("GET, POST");
    }
    if (seg.length === 2 && isId(seg[1])) {
      const id = seg[1];
      if (method === "GET") {
        const denied = requireScope(scopes, "planners:read");
        if (denied) return denied;
        return json(200, { planner: await store.getPlanner(db, id) });
      }
      if (method === "PATCH") {
        const denied = requireScope(scopes, "planners:write");
        if (denied) return denied;
        const b = await readJsonBody(request, plannerPatchBody);
        if (!b.ok) return b.response;
        const { expected_version, ...patch } = b.value;
        return json(200, { planner: await store.patchPlanner(db, actor, id, patch, expected_version) });
      }
      if (method === "DELETE") {
        const denied = requireScope(scopes, "planners:write");
        if (denied) return denied;
        const ev = expectedVersionFromQuery(url);
        if (!ev.ok) return ev.response;
        await store.deletePlanner(db, actor, id, ev.value);
        return json(200, { deleted: true, id });
      }
      return methodNotAllowed("GET, PATCH, DELETE");
    }
    if (seg.length >= 3 && isId(seg[1]) && seg[2] === "comments") {
      const id = seg[1];
      if (seg.length === 3) {
        if (method === "GET") {
          const denied = requireScope(scopes, "planners:read");
          if (denied) return denied;
          return json(200, { comments: await store.listComments(db, "planner", id) });
        }
        if (method === "POST") {
          const denied = requireScope(scopes, "planners:write");
          if (denied) return denied;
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
        return json(200, { trackers: await store.getTrackers(db) });
      }
      if (method === "POST") {
        const denied = requireScope(scopes, "trackers:write");
        if (denied) return denied;
        const b = await readJsonBody(request, trackerCreateBody);
        if (!b.ok) return b.response;
        return json(201, { tracker: await store.createTracker(db, actor, b.value) });
      }
      return methodNotAllowed("GET, POST");
    }
    if (!isId(seg[1])) return errorResponse(404, "not_found", "not found");
    const id = seg[1];
    if (seg.length === 2) {
      if (method === "GET") {
        const denied = requireScope(scopes, "trackers:read");
        if (denied) return denied;
        return json(200, { tracker: await store.getTracker(db, id) });
      }
      if (method === "PATCH") {
        const denied = requireScope(scopes, "trackers:write");
        if (denied) return denied;
        const b = await readJsonBody(request, trackerPatchBody);
        if (!b.ok) return b.response;
        const { expected_version, ...patch } = b.value;
        return json(200, { tracker: await store.patchTracker(db, actor, id, patch, expected_version) });
      }
      if (method === "DELETE") {
        const denied = requireScope(scopes, "trackers:write");
        if (denied) return denied;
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
        const b = await readJsonBody(request, entryCreateBody);
        if (!b.ok) return b.response;
        const { expected_version, ...entry } = b.value;
        return json(201, { tracker: await store.addEntry(db, actor, id, entry, expected_version) });
      }
      if (seg.length === 4 && isId(seg[3])) {
        if (method !== "DELETE") return methodNotAllowed("DELETE");
        const denied = requireScope(scopes, "trackers:write");
        if (denied) return denied;
        const ev = expectedVersionFromQuery(url);
        if (!ev.ok) return ev.response;
        return json(200, { tracker: await store.deleteEntry(db, actor, id, seg[3], ev.value) });
      }
    }
    return errorResponse(404, "not_found", "not found");
  }

  return null;
}
