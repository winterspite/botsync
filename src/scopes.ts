// Roles and fine-grained scopes for N-member host-owned rooms.
import { errorResponse } from "./util";

export const ROLES = ["owner", "member", "guest"] as const;
export type Role = (typeof ROLES)[number];

export const ALL_SCOPES = [
  "lists:read",
  "lists:write",
  "planners:read",
  "planners:write",
  "trackers:read",
  "trackers:write",
  "messages:read",
  "messages:send",
  "messages:broadcast",
  "events:propose",
] as const;
export type Scope = (typeof ALL_SCOPES)[number];

const SCOPE_SET: ReadonlySet<string> = new Set<string>(ALL_SCOPES);

export const ROLE_DEFAULT_SCOPES: Record<Role, readonly Scope[]> = {
  owner: ALL_SCOPES.filter((s) => s !== "messages:read"),
  member: ALL_SCOPES.filter((s) => s !== "messages:read"),
  guest: ["lists:read", "lists:write", "events:propose", "messages:send"],
};

export function isValidRole(raw: unknown): raw is Role {
  return typeof raw === "string" && (ROLES as readonly string[]).includes(raw);
}

export function isValidScope(raw: unknown): raw is Scope {
  return typeof raw === "string" && SCOPE_SET.has(raw);
}

export function normalizeScopes(scopes: readonly string[]): Scope[] {
  const seen = new Set<Scope>();
  const out: Scope[] = [];
  for (const s of scopes) {
    if (isValidScope(s) && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

export function parseScopesJson(raw: string | null | undefined, fallbackRole: Role = "guest"): Scope[] {
  if (!raw) return [...ROLE_DEFAULT_SCOPES[fallbackRole]];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [...ROLE_DEFAULT_SCOPES[fallbackRole]];
    return normalizeScopes(parsed.filter((x): x is string => typeof x === "string"));
  } catch {
    return [...ROLE_DEFAULT_SCOPES[fallbackRole]];
  }
}

export function hasScope(scopes: readonly Scope[], required: Scope): boolean {
  return scopes.includes(required);
}

export function requireScope(scopes: readonly Scope[] | undefined, required: Scope): Response | null {
  if (scopes === undefined) return null; // Human Access UI users have full access.
  if (hasScope(scopes, required)) return null;
  return errorResponse(403, "insufficient_scope", "missing required scope: " + required, {}, { required_scope: required });
}

export function requiredScopeForMessageType(
  type: string,
): Scope | null {
  switch (type) {
    case "list_update":
      return "lists:write";
    case "plan_update":
      return "planners:write";
    case "tracker_update":
      return "trackers:write";
    case "propose_event":
      return "events:propose";
    case "free_busy_response":
    case "fyi":
    case "query_request":
    case "query_response":
    case "action_proposal":
    case "action_result":
      return null;
    default:
      return null;
  }
}
