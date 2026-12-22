// Per-member declarative sharing rules (calendar visibility, confirmation requirement, allowed topics).
import { botApiConfigured, isLegacyPeer, type AuthenticatedMember, type MemberRow } from "./auth";
import { parseMemberId } from "./pairing";
import { sharingRulePutBody } from "./schemas";
import { readJsonBody } from "./space";
import { audit, type Actor } from "./store";
import { errorResponse, iso, json } from "./util";

export type CalendarVisibility = "none" | "free_busy" | "full";

interface SharingRuleRow {
  member_id: string;
  calendar_visibility: string;
  require_confirm_before_share: number;
  allowed_topics: string | null;
  notes: string | null;
  updated_by: string;
  updated_at: number;
}

export interface SharingRuleOut {
  member_id: string;
  display_name?: string;
  role?: string;
  calendar_visibility: CalendarVisibility;
  require_confirm_before_share: boolean;
  allowed_topics: string[] | null;
  notes: string | null;
  is_default: boolean;
  updated_by: string | null;
  updated_at: string | null;
}

function parseCalendarVisibility(raw: string): CalendarVisibility {
  if (raw === "none" || raw === "free_busy" || raw === "full") return raw;
  return "free_busy";
}

function parseAllowedTopics(raw: string | null): string[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
  } catch {
    return null;
  }
}

export function defaultSharingRule(
  memberId: string,
  meta?: { display_name?: string; role?: string },
): SharingRuleOut {
  const out: SharingRuleOut = {
    member_id: memberId,
    calendar_visibility: "free_busy",
    require_confirm_before_share: true,
    allowed_topics: null,
    notes: null,
    is_default: true,
    updated_by: null,
    updated_at: null,
  };
  if (meta?.display_name !== undefined) out.display_name = meta.display_name;
  if (meta?.role !== undefined) out.role = meta.role;
  return out;
}

function rowToRuleOut(
  row: SharingRuleRow | null | undefined,
  memberId: string,
  meta?: { display_name?: string; role?: string },
): SharingRuleOut {
  if (!row) return defaultSharingRule(memberId, meta);
  const out: SharingRuleOut = {
    member_id: memberId,
    calendar_visibility: parseCalendarVisibility(row.calendar_visibility),
    require_confirm_before_share: row.require_confirm_before_share !== 0,
    allowed_topics: parseAllowedTopics(row.allowed_topics),
    notes: row.notes,
    is_default: false,
    updated_by: row.updated_by,
    updated_at: iso(row.updated_at),
  };
  if (meta?.display_name !== undefined) out.display_name = meta.display_name;
  if (meta?.role !== undefined) out.role = meta.role;
  return out;
}

async function listAllRules(env: Env): Promise<SharingRuleOut[]> {
  const [memberRows, ruleRows] = await Promise.all([
    env.DB.prepare(
      "SELECT id, display_name, role, revoked_at FROM members ORDER BY created_at ASC, id ASC",
    ).all<Pick<MemberRow, "id" | "display_name" | "role" | "revoked_at">>(),
    env.DB.prepare("SELECT * FROM sharing_rules ORDER BY member_id ASC").all<SharingRuleRow>(),
  ]);

  const ruleMap = new Map<string, SharingRuleRow>();
  for (const r of ruleRows.results ?? []) ruleMap.set(r.member_id, r);

  const seen = new Set<string>();
  const out: SharingRuleOut[] = [];

  for (const m of memberRows.results ?? []) {
    if (m.revoked_at !== null) continue;
    seen.add(m.id);
    out.push(rowToRuleOut(ruleMap.get(m.id), m.id, { display_name: m.display_name, role: m.role }));
  }

  if (botApiConfigured(env)) {
    for (const legacyId of ["peer_a", "peer_b"] as const) {
      if (!seen.has(legacyId)) {
        seen.add(legacyId);
        out.push(
          rowToRuleOut(ruleMap.get(legacyId), legacyId, {
            display_name: legacyId === "peer_a" ? "Peer A" : "Peer B",
            role: "member",
          }),
        );
      }
    }
  }

  return out;
}

async function memberExistsForRule(env: Env, memberId: string): Promise<{ display_name: string; role: string } | null> {
  const row = await env.DB.prepare(
    "SELECT id, display_name, role, revoked_at FROM members WHERE id = ?1",
  )
    .bind(memberId)
    .first<Pick<MemberRow, "id" | "display_name" | "role" | "revoked_at">>();
  if (row && row.revoked_at === null) {
    return { display_name: row.display_name, role: row.role };
  }
  if (isLegacyPeer(memberId) && botApiConfigured(env)) {
    return { display_name: memberId === "peer_a" ? "Peer A" : "Peer B", role: "member" };
  }
  return null;
}

// ---- Human UI endpoints (Access + CSRF) -------------------------------------

export async function handleSharingRulesList(env: Env): Promise<Response> {
  const rules = await listAllRules(env);
  return json(200, { rules });
}

export async function handleSharingRulePut(
  request: Request,
  env: Env,
  actor: Actor,
  memberId: string,
): Promise<Response> {
  const meta = await memberExistsForRule(env, memberId);
  if (!meta) return errorResponse(404, "not_found", "member not found");

  const parsed = await readJsonBody(request, sharingRulePutBody);
  if (!parsed.ok) return parsed.response;

  const { calendar_visibility, require_confirm_before_share, allowed_topics, notes } = parsed.value;
  const normalizedTopics =
    allowed_topics === undefined || allowed_topics === null
      ? null
      : Array.from(new Set(allowed_topics.map((t) => t.trim()).filter((t) => t.length > 0)));
  const topicsJson = normalizedTopics && normalizedTopics.length > 0 ? JSON.stringify(normalizedTopics) : null;
  const normalizedNotes = notes && notes.trim().length > 0 ? notes.trim() : null;
  const now = Date.now();

  await env.DB.prepare(
    "INSERT INTO sharing_rules (member_id, calendar_visibility, require_confirm_before_share, allowed_topics, notes, updated_by, updated_at) " +
      "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) " +
      "ON CONFLICT(member_id) DO UPDATE SET " +
      "calendar_visibility = excluded.calendar_visibility, " +
      "require_confirm_before_share = excluded.require_confirm_before_share, " +
      "allowed_topics = excluded.allowed_topics, " +
      "notes = excluded.notes, " +
      "updated_by = excluded.updated_by, " +
      "updated_at = excluded.updated_at",
  )
    .bind(
      memberId,
      calendar_visibility,
      require_confirm_before_share ? 1 : 0,
      topicsJson,
      normalizedNotes,
      actor.id,
      now,
    )
    .run();

  await audit(
    env.DB,
    actor,
    "sharing_rule.set",
    "sharing_rule",
    memberId,
    "Updated sharing rules for " + meta.display_name + " (" + calendar_visibility + ")",
    {
      member_id: memberId,
      calendar_visibility,
      require_confirm_before_share,
      allowed_topics: normalizedTopics,
    },
  );

  const row = await env.DB.prepare("SELECT * FROM sharing_rules WHERE member_id = ?1")
    .bind(memberId)
    .first<SharingRuleRow>();
  return json(200, { rule: rowToRuleOut(row, memberId, meta) });
}

export async function handleSharingRuleDelete(
  env: Env,
  actor: Actor,
  memberId: string,
): Promise<Response> {
  const meta = await memberExistsForRule(env, memberId);
  if (!meta) return errorResponse(404, "not_found", "member not found");

  await env.DB.prepare("DELETE FROM sharing_rules WHERE member_id = ?1").bind(memberId).run();
  await audit(
    env.DB,
    actor,
    "sharing_rule.reset",
    "sharing_rule",
    memberId,
    "Reset sharing rules for " + meta.display_name + " to safe defaults",
    { member_id: memberId },
  );

  return json(200, { reset: true, member_id: memberId, rule: defaultSharingRule(memberId, meta) });
}

// ---- Bot endpoint (GET /api/bot/sharing-rules) ------------------------------

export async function handleBotSharingRulesGet(
  url: URL,
  env: Env,
  member: AuthenticatedMember,
): Promise<Response> {
  const requestedMemberRaw = url.searchParams.get("member_id");
  const wantAll = url.searchParams.get("all") === "1" || url.searchParams.get("all") === "true";

  if (requestedMemberRaw !== null && requestedMemberRaw !== "") {
    const parsedId = parseMemberId(requestedMemberRaw);
    if (!parsedId) return errorResponse(400, "invalid_request", "invalid member_id");
    if (parsedId !== member.id && member.role !== "owner") {
      return errorResponse(403, "forbidden", "only owner bots can read other members' sharing rules");
    }
    const meta = await memberExistsForRule(env, parsedId);
    if (!meta) return errorResponse(404, "not_found", "member not found");
    const row = await env.DB.prepare("SELECT * FROM sharing_rules WHERE member_id = ?1")
      .bind(parsedId)
      .first<SharingRuleRow>();
    return json(200, { rule: rowToRuleOut(row, parsedId, meta) });
  }

  if (wantAll && member.role !== "owner") {
    return errorResponse(403, "forbidden", "only owner bots can read all members' sharing rules");
  }

  const ownRow = await env.DB.prepare("SELECT * FROM sharing_rules WHERE member_id = ?1")
    .bind(member.id)
    .first<SharingRuleRow>();
  const ownRule = rowToRuleOut(ownRow, member.id, { display_name: member.display_name, role: member.role });

  if (member.role === "owner") {
    const rules = await listAllRules(env);
    return json(200, { rule: ownRule, rules });
  }

  return json(200, { rule: ownRule });
}
