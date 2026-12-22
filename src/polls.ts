// Space-scoped date and option polls with voting, tallying, and conversion to proposed Planners.
import type { AuthenticatedMember } from "./auth";
import { pollCloseBody, pollConvertBody, pollCreateBody, pollVoteBody, spaceIdSchema } from "./schemas";
import { requireScope, type Scope } from "./scopes";
import { readJsonBody } from "./space";
import {
  DEFAULT_SPACE_ID,
  getMemberSpaceRoles,
  requireSpaceRole,
  spaceExists,
} from "./spaces";
import { audit, createPlanner, NotFoundError, type Actor } from "./store";
import { errorResponse, iso, json, methodNotAllowed, UUID_RE } from "./util";

interface PollRow {
  id: string;
  space_id: string;
  title: string;
  description: string | null;
  kind: string;
  status: string;
  multi_select: number;
  created_by_type: string;
  created_by_id: string;
  created_by_name: string;
  closed_at: number | null;
  winning_option_id: string | null;
  planner_id: string | null;
  created_at: number;
  updated_at: number;
}

interface PollOptionRow {
  id: string;
  poll_id: string;
  label: string;
  starts_at: string | null;
  ends_at: string | null;
  position: number;
}

interface PollVoteRow {
  poll_id: string;
  option_id: string;
  voter_type: string;
  voter_id: string;
  voter_name: string;
  voted_at: number;
}

export interface PollOptionOut {
  id: string;
  label: string;
  starts_at: string | null;
  ends_at: string | null;
  position: number;
  vote_count: number;
  voters: { voter_type: string; voter_id: string; voter_name: string; voted_at: string | null }[];
}

export interface PollOut {
  id: string;
  space_id: string;
  title: string;
  description: string | null;
  kind: "date" | "option";
  status: "open" | "closed";
  multi_select: boolean;
  created_by_type: string;
  created_by_id: string;
  created_by_name: string;
  closed_at: string | null;
  winning_option_id: string | null;
  planner_id: string | null;
  total_votes: number;
  unique_voters: number;
  my_votes: string[];
  options: PollOptionOut[];
  created_at: string | null;
  updated_at: string | null;
}

function actorName(actor: Actor): string {
  return actor.name && actor.name.trim().length > 0 ? actor.name.trim() : actor.id;
}

function assemblePoll(
  poll: PollRow,
  options: PollOptionRow[],
  votes: PollVoteRow[],
  viewerId: string,
): PollOut {
  const votesByOption = new Map<string, PollVoteRow[]>();
  const voterSet = new Set<string>();
  const myVotes: string[] = [];

  for (const v of votes) {
    const arr = votesByOption.get(v.option_id) ?? [];
    arr.push(v);
    votesByOption.set(v.option_id, arr);
    voterSet.add(v.voter_id);
    if (v.voter_id === viewerId) myVotes.push(v.option_id);
  }

  const optOut: PollOptionOut[] = options.map((o) => {
    const ov = votesByOption.get(o.id) ?? [];
    return {
      id: o.id,
      label: o.label,
      starts_at: o.starts_at,
      ends_at: o.ends_at,
      position: o.position,
      vote_count: ov.length,
      voters: ov.map((v) => ({
        voter_type: v.voter_type,
        voter_id: v.voter_id,
        voter_name: v.voter_name,
        voted_at: iso(v.voted_at),
      })),
    };
  });

  return {
    id: poll.id,
    space_id: poll.space_id,
    title: poll.title,
    description: poll.description,
    kind: poll.kind === "date" ? "date" : "option",
    status: poll.status === "closed" ? "closed" : "open",
    multi_select: poll.multi_select === 1,
    created_by_type: poll.created_by_type,
    created_by_id: poll.created_by_id,
    created_by_name: poll.created_by_name,
    closed_at: iso(poll.closed_at),
    winning_option_id: poll.winning_option_id,
    planner_id: poll.planner_id,
    total_votes: votes.length,
    unique_voters: voterSet.size,
    my_votes: myVotes,
    options: optOut,
    created_at: iso(poll.created_at),
    updated_at: iso(poll.updated_at),
  };
}

async function getPollRow(db: D1Database, pollId: string): Promise<PollRow> {
  const row = await db.prepare("SELECT * FROM polls WHERE id = ?1").bind(pollId).first<PollRow>();
  if (!row) throw new NotFoundError("poll not found");
  return row;
}

async function loadPollOut(db: D1Database, pollId: string, viewerId: string): Promise<PollOut> {
  const [poll, options, votes] = await Promise.all([
    getPollRow(db, pollId),
    db.prepare("SELECT * FROM poll_options WHERE poll_id = ?1 ORDER BY position ASC, id ASC").bind(pollId).all<PollOptionRow>(),
    db.prepare("SELECT * FROM poll_votes WHERE poll_id = ?1 ORDER BY voted_at ASC").bind(pollId).all<PollVoteRow>(),
  ]);
  return assemblePoll(poll, options.results ?? [], votes.results ?? [], viewerId);
}

function pickWinningOption(options: PollOptionOut[], requestedId?: string | null): PollOptionOut | null {
  if (requestedId) {
    return options.find((o) => o.id === requestedId) ?? null;
  }
  let best: PollOptionOut | null = null;
  for (const o of options) {
    if (!best || o.vote_count > best.vote_count) {
      best = o;
    }
  }
  return best;
}

/**
 * Handles /polls routes for both the human Access UI (prefix="/api") and bots (prefix="/api/bot").
 * Returns null if the path does not match a /polls route.
 */
export async function handlePolls(
  request: Request,
  env: Env,
  actor: Actor,
  prefix: string,
  url: URL,
  scopes?: readonly Scope[],
  member?: AuthenticatedMember,
): Promise<Response | null> {
  const path = url.pathname.replace(/\/+$/, "");
  if (!path.startsWith(prefix + "/polls")) return null;
  const sub = path.slice(prefix.length);
  const method = request.method.toUpperCase();

  // ---- Collection: GET/POST /polls ------------------------------------------
  if (sub === "/polls") {
    if (method === "GET") {
      const denied = requireScope(scopes, "planners:read");
      if (denied) return denied;

      const rawSpace = url.searchParams.get("space_id");
      let spaceId: string | undefined;
      if (rawSpace !== null && rawSpace !== "") {
        const parsed = spaceIdSchema.safeParse(rawSpace);
        if (!parsed.success) return errorResponse(400, "invalid_request", "invalid space_id query parameter");
        spaceId = parsed.data;
      }

      const rawStatus = url.searchParams.get("status");
      if (rawStatus !== null && rawStatus !== "" && rawStatus !== "open" && rawStatus !== "closed") {
        return errorResponse(400, "invalid_request", "status must be 'open' or 'closed'");
      }
      const statusFilter = rawStatus === "open" || rawStatus === "closed" ? rawStatus : null;

      let allowedSpaceIds: Set<string> | null = null;
      if (member) {
        if (spaceId) {
          const spDenied = await requireSpaceRole(env.DB, member, spaceId, "view");
          if (spDenied) return spDenied;
        } else {
          const roles = await getMemberSpaceRoles(env.DB, member);
          allowedSpaceIds = new Set(roles.keys());
          if (allowedSpaceIds.size === 0) return json(200, { polls: [] });
        }
      }

      const pollRows = spaceId
        ? await env.DB.prepare(
            "SELECT * FROM polls WHERE space_id = ?1 AND (?2 IS NULL OR status = ?2) ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, updated_at DESC LIMIT 200",
          )
            .bind(spaceId, statusFilter)
            .all<PollRow>()
        : await env.DB.prepare(
            "SELECT * FROM polls WHERE (?1 IS NULL OR status = ?1) ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, updated_at DESC LIMIT 200",
          )
            .bind(statusFilter)
            .all<PollRow>();

      const filteredPolls = (pollRows.results ?? []).filter((p) => !allowedSpaceIds || allowedSpaceIds.has(p.space_id));
      if (filteredPolls.length === 0) return json(200, { polls: [] });

      const [allOptions, allVotes] = await Promise.all([
        env.DB.prepare("SELECT * FROM poll_options ORDER BY position ASC, id ASC LIMIT 4000").all<PollOptionRow>(),
        env.DB.prepare("SELECT * FROM poll_votes ORDER BY voted_at ASC LIMIT 20000").all<PollVoteRow>(),
      ]);

      const optByPoll = new Map<string, PollOptionRow[]>();
      for (const o of allOptions.results ?? []) {
        const arr = optByPoll.get(o.poll_id) ?? [];
        arr.push(o);
        optByPoll.set(o.poll_id, arr);
      }
      const voteByPoll = new Map<string, PollVoteRow[]>();
      for (const v of allVotes.results ?? []) {
        const arr = voteByPoll.get(v.poll_id) ?? [];
        arr.push(v);
        voteByPoll.set(v.poll_id, arr);
      }

      const polls = filteredPolls.map((p) =>
        assemblePoll(p, optByPoll.get(p.id) ?? [], voteByPoll.get(p.id) ?? [], actor.id),
      );
      return json(200, { polls });
    }

    if (method === "POST") {
      const denied = requireScope(scopes, "planners:write");
      if (denied) return denied;

      const body = await readJsonBody(request, pollCreateBody);
      if (!body.ok) return body.response;

      const targetSpaceId = body.value.space_id ?? DEFAULT_SPACE_ID;
      if (!(await spaceExists(env.DB, targetSpaceId))) {
        return errorResponse(404, "not_found", "space not found");
      }
      const spDenied = await requireSpaceRole(env.DB, member, targetSpaceId, "edit");
      if (spDenied) return spDenied;

      const pollId = crypto.randomUUID();
      const now = Date.now();
      const creatorName = actorName(actor);

      const statements: D1PreparedStatement[] = [
        env.DB.prepare(
          "INSERT INTO polls (id, space_id, title, description, kind, status, multi_select, created_by_type, created_by_id, created_by_name, created_at, updated_at) " +
            "VALUES (?1, ?2, ?3, ?4, ?5, 'open', ?6, ?7, ?8, ?9, ?10, ?10)",
        ).bind(
          pollId,
          targetSpaceId,
          body.value.title,
          body.value.description ?? null,
          body.value.kind,
          body.value.multi_select ? 1 : 0,
          actor.kind,
          actor.id,
          creatorName,
          now,
        ),
      ];

      body.value.options.forEach((opt, idx) => {
        statements.push(
          env.DB.prepare(
            "INSERT INTO poll_options (id, poll_id, label, starts_at, ends_at, position) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
          ).bind(crypto.randomUUID(), pollId, opt.label, opt.starts_at ?? null, opt.ends_at ?? null, idx),
        );
      });

      await env.DB.batch(statements);
      await audit(env.DB, actor, "poll.create", "poll", pollId, 'Created poll "' + body.value.title + '"', {
        space_id: targetSpaceId,
        kind: body.value.kind,
        option_count: body.value.options.length,
      });

      return json(201, { poll: await loadPollOut(env.DB, pollId, actor.id) });
    }

    return methodNotAllowed("GET, POST");
  }

  // ---- Vote remove: DELETE /polls/:id/vote/:option_id -----------------------
  let m = /^\/polls\/([^/]+)\/vote\/([^/]+)$/.exec(sub);
  if (m && m[1] && m[2]) {
    if (!UUID_RE.test(m[1]) || !UUID_RE.test(m[2])) return errorResponse(404, "not_found", "poll or option not found");
    if (method !== "DELETE") return methodNotAllowed("DELETE");
    const denied = requireScope(scopes, "planners:write");
    if (denied) return denied;

    const poll = await getPollRow(env.DB, m[1]);
    const spDenied = await requireSpaceRole(env.DB, member, poll.space_id, "use");
    if (spDenied) return spDenied;
    if (poll.status !== "open") return errorResponse(409, "poll_closed", "poll is closed");

    await env.DB.prepare("DELETE FROM poll_votes WHERE poll_id = ?1 AND option_id = ?2 AND voter_id = ?3")
      .bind(m[1], m[2], actor.id)
      .run();
    return json(200, { poll: await loadPollOut(env.DB, m[1], actor.id) });
  }

  // ---- Vote: POST /polls/:id/vote -------------------------------------------
  m = /^\/polls\/([^/]+)\/vote$/.exec(sub);
  if (m && m[1]) {
    if (!UUID_RE.test(m[1])) return errorResponse(404, "not_found", "poll not found");
    if (method !== "POST") return methodNotAllowed("POST");
    const denied = requireScope(scopes, "planners:write");
    if (denied) return denied;

    const poll = await getPollRow(env.DB, m[1]);
    const spDenied = await requireSpaceRole(env.DB, member, poll.space_id, "use");
    if (spDenied) return spDenied;
    if (poll.status !== "open") return errorResponse(409, "poll_closed", "poll is closed");

    const body = await readJsonBody(request, pollVoteBody);
    if (!body.ok) return body.response;

    const opt = await env.DB.prepare("SELECT id FROM poll_options WHERE id = ?1 AND poll_id = ?2")
      .bind(body.value.option_id, m[1])
      .first<{ id: string }>();
    if (!opt) return errorResponse(404, "not_found", "poll option not found");

    const now = Date.now();
    if (body.value.remove) {
      await env.DB.prepare("DELETE FROM poll_votes WHERE poll_id = ?1 AND option_id = ?2 AND voter_id = ?3")
        .bind(m[1], body.value.option_id, actor.id)
        .run();
    } else if (poll.multi_select === 0) {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM poll_votes WHERE poll_id = ?1 AND voter_id = ?2").bind(m[1], actor.id),
        env.DB.prepare(
          "INSERT INTO poll_votes (poll_id, option_id, voter_type, voter_id, voter_name, voted_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        ).bind(m[1], body.value.option_id, actor.kind, actor.id, actorName(actor), now),
        env.DB.prepare("UPDATE polls SET updated_at = ?2 WHERE id = ?1").bind(m[1], now),
      ]);
    } else {
      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO poll_votes (poll_id, option_id, voter_type, voter_id, voter_name, voted_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6) " +
            "ON CONFLICT(poll_id, option_id, voter_id) DO UPDATE SET voter_name = excluded.voter_name, voted_at = excluded.voted_at",
        ).bind(m[1], body.value.option_id, actor.kind, actor.id, actorName(actor), now),
        env.DB.prepare("UPDATE polls SET updated_at = ?2 WHERE id = ?1").bind(m[1], now),
      ]);
    }

    return json(200, { poll: await loadPollOut(env.DB, m[1], actor.id) });
  }

  // ---- Close: POST /polls/:id/close -----------------------------------------
  m = /^\/polls\/([^/]+)\/close$/.exec(sub);
  if (m && m[1]) {
    if (!UUID_RE.test(m[1])) return errorResponse(404, "not_found", "poll not found");
    if (method !== "POST") return methodNotAllowed("POST");
    const denied = requireScope(scopes, "planners:write");
    if (denied) return denied;

    const pollRow = await getPollRow(env.DB, m[1]);
    const spDenied = await requireSpaceRole(env.DB, member, pollRow.space_id, "edit");
    if (spDenied) return spDenied;

    const body = await readJsonBody(request, pollCloseBody, true);
    if (!body.ok) return body.response;

    const current = await loadPollOut(env.DB, m[1], actor.id);
    const requestedWinner = body.value.winning_option_id;
    if (requestedWinner && !current.options.some((o) => o.id === requestedWinner)) {
      return errorResponse(404, "not_found", "winning_option_id not found on this poll");
    }
    const winner = pickWinningOption(current.options, requestedWinner);
    const now = Date.now();

    await env.DB.prepare(
      "UPDATE polls SET status = 'closed', closed_at = COALESCE(closed_at, ?2), winning_option_id = ?3, updated_at = ?2 WHERE id = ?1",
    )
      .bind(m[1], now, winner?.id ?? null)
      .run();

    await audit(env.DB, actor, "poll.close", "poll", m[1], 'Closed poll "' + pollRow.title + '"', {
      space_id: pollRow.space_id,
      winning_option_id: winner?.id ?? null,
    });
    return json(200, { poll: await loadPollOut(env.DB, m[1], actor.id) });
  }

  // ---- Convert winner to proposed Planner: POST /polls/:id/convert ----------
  m = /^\/polls\/([^/]+)\/convert$/.exec(sub);
  if (m && m[1]) {
    if (!UUID_RE.test(m[1])) return errorResponse(404, "not_found", "poll not found");
    if (method !== "POST") return methodNotAllowed("POST");
    const denied = requireScope(scopes, "planners:write");
    if (denied) return denied;

    const pollRow = await getPollRow(env.DB, m[1]);
    const spDenied = await requireSpaceRole(env.DB, member, pollRow.space_id, "edit");
    if (spDenied) return spDenied;

    if (pollRow.planner_id) {
      return errorResponse(409, "already_converted", "poll was already converted into a planner", {}, { planner_id: pollRow.planner_id });
    }

    const body = await readJsonBody(request, pollConvertBody, true);
    if (!body.ok) return body.response;

    const current = await loadPollOut(env.DB, m[1], actor.id);
    const chosenId = body.value.option_id ?? current.winning_option_id;
    if (body.value.option_id && !current.options.some((o) => o.id === body.value.option_id)) {
      return errorResponse(404, "not_found", "option_id not found on this poll");
    }
    const chosen = pickWinningOption(current.options, chosenId);
    if (!chosen) return errorResponse(400, "invalid_request", "poll has no selectable option");

    const title =
      body.value.title ??
      (current.kind === "date" ? current.title : (current.title + " — " + chosen.label).slice(0, 200));
    const notesParts: string[] = [];
    if (body.value.notes) notesParts.push(body.value.notes);
    else if (current.description) notesParts.push(current.description);
    notesParts.push('From poll "' + current.title + '" (winning option: ' + chosen.label + ", " + chosen.vote_count + " vote(s)).");
    const notes = notesParts.join("\n\n").slice(0, 4000);

    const planner = await createPlanner(env.DB, actor, {
      space_id: pollRow.space_id,
      title,
      notes,
      starts_at: chosen.starts_at,
      ends_at: chosen.ends_at,
      location: body.value.location ?? null,
      status: "proposed",
    });

    const now = Date.now();
    await env.DB.prepare(
      "UPDATE polls SET status = 'closed', closed_at = COALESCE(closed_at, ?2), winning_option_id = ?3, planner_id = ?4, updated_at = ?2 WHERE id = ?1",
    )
      .bind(m[1], now, chosen.id, planner.id)
      .run();

    await audit(env.DB, actor, "poll.convert", "poll", m[1], 'Converted poll "' + pollRow.title + '" to proposed event', {
      space_id: pollRow.space_id,
      winning_option_id: chosen.id,
      planner_id: planner.id,
    });

    return json(201, { poll: await loadPollOut(env.DB, m[1], actor.id), planner });
  }

  // ---- Single poll: GET / DELETE /polls/:id ---------------------------------
  m = /^\/polls\/([^/]+)$/.exec(sub);
  if (m && m[1]) {
    if (!UUID_RE.test(m[1])) return errorResponse(404, "not_found", "poll not found");
    if (method === "GET") {
      const denied = requireScope(scopes, "planners:read");
      if (denied) return denied;
      const pollRow = await getPollRow(env.DB, m[1]);
      const spDenied = await requireSpaceRole(env.DB, member, pollRow.space_id, "view");
      if (spDenied) return spDenied;
      return json(200, { poll: await loadPollOut(env.DB, m[1], actor.id) });
    }
    if (method === "DELETE") {
      const denied = requireScope(scopes, "planners:write");
      if (denied) return denied;
      const pollRow = await getPollRow(env.DB, m[1]);
      const spDenied = await requireSpaceRole(env.DB, member, pollRow.space_id, "edit");
      if (spDenied) return spDenied;
      await env.DB.batch([
        env.DB.prepare("DELETE FROM poll_votes WHERE poll_id = ?1").bind(m[1]),
        env.DB.prepare("DELETE FROM poll_options WHERE poll_id = ?1").bind(m[1]),
        env.DB.prepare("DELETE FROM polls WHERE id = ?1").bind(m[1]),
      ]);
      await audit(env.DB, actor, "poll.delete", "poll", m[1], 'Deleted poll "' + pollRow.title + '"', {
        space_id: pollRow.space_id,
      });
      return json(200, { deleted: true, id: m[1] });
    }
    return methodNotAllowed("GET, DELETE");
  }

  return null;
}
