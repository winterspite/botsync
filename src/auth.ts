// Authentication: bot bearer tokens (D1 members + legacy env fallback) and Cloudflare Access identity for the web UI.
import { isValidRole, parseScopesJson, ROLE_DEFAULT_SCOPES, type Role, type Scope } from "./scopes";
import { sha256Hex, timingSafeEqualStrings } from "./util";

export type PeerId = "peer_a" | "peer_b";
export const PEERS: readonly PeerId[] = ["peer_a", "peer_b"];

export function isLegacyPeer(id: string): id is PeerId {
  return id === "peer_a" || id === "peer_b";
}

export function otherPeer(p: PeerId): PeerId {
  return p === "peer_a" ? "peer_b" : "peer_a";
}

export interface AuthenticatedMember {
  id: string;
  display_name: string;
  role: Role;
  scopes: Scope[];
  source: "paired" | "env";
}

export interface MemberRow {
  id: string;
  display_name: string;
  role: string;
  scopes_json: string;
  token_hash: string | null;
  prev_token_hash: string | null;
  webhook_url: string | null;
  webhook_secret_enc: string | null;
  webhook_auth: string | null;
  paired_at: number | null;
  paired_by: string | null;
  revoked_at: number | null;
  created_at: number;
}

function bearerToken(request: Request): string | null {
  const h = request.headers.get("Authorization");
  if (!h || h.length > 600) return null;
  const m = /^Bearer ([^\s]+)$/i.exec(h);
  return m && m[1] ? m[1] : null;
}

const MIN_PEER_TOKEN_LENGTH = 32;

function usable(t: string | undefined): t is string {
  return typeof t === "string" && t.length >= MIN_PEER_TOKEN_LENGTH && t.length <= 512;
}

export function botApiConfigured(env: Env): boolean {
  const a = env.PEER_A_TOKEN;
  const b = env.PEER_B_TOKEN;
  if (!usable(a) || !usable(b)) return false;
  // Tokens must be unique across peers, otherwise identity would be ambiguous.
  const all = [a, b, env.PEER_A_TOKEN_NEXT, env.PEER_B_TOKEN_NEXT].filter((t): t is string => typeof t === "string" && t !== "");
  return new Set(all).size === all.length;
}

/** True if either env peer tokens are configured OR at least one active paired member exists in D1. */
export async function isBotApiConfigured(env: Env): Promise<boolean> {
  if (botApiConfigured(env)) return true;
  try {
    const row = await env.DB.prepare(
      "SELECT 1 AS ok FROM members WHERE revoked_at IS NULL AND token_hash IS NOT NULL AND token_hash != '' LIMIT 1",
    ).first<{ ok: number }>();
    return row !== null;
  } catch {
    return false;
  }
}

function rowToMember(row: MemberRow, source: "paired" | "env"): AuthenticatedMember {
  const role: Role = isValidRole(row.role) ? row.role : "guest";
  return {
    id: row.id,
    display_name: row.display_name,
    role,
    scopes: parseScopesJson(row.scopes_json, role),
    source,
  };
}

function envMember(peer: PeerId): AuthenticatedMember {
  return {
    id: peer,
    display_name: peer === "peer_a" ? "Peer A" : "Peer B",
    role: "member",
    scopes: [...ROLE_DEFAULT_SCOPES.member],
    source: "env",
  };
}

/**
 * Returns all active members that can send/receive messages:
 * active D1 members with a paired token, plus env-backed peer_a / peer_b if configured.
 */
export async function listActiveMembers(env: Env): Promise<AuthenticatedMember[]> {
  const byId = new Map<string, AuthenticatedMember>();
  const envOk = botApiConfigured(env);
  try {
    const rows = await env.DB.prepare(
      "SELECT * FROM members WHERE revoked_at IS NULL ORDER BY created_at ASC, id ASC",
    ).all<MemberRow>();
    for (const row of rows.results ?? []) {
      const hasToken = typeof row.token_hash === "string" && row.token_hash.length === 64;
      if (hasToken) {
        byId.set(row.id, rowToMember(row, "paired"));
      } else if (envOk && isLegacyPeer(row.id)) {
        // Env-authenticated peer that stored a webhook row (token_hash NULL).
        byId.set(row.id, rowToMember(row, "env"));
      }
    }
  } catch {
    // Fall through to env fallback.
  }
  if (envOk) {
    for (const p of PEERS) {
      if (!byId.has(p)) byId.set(p, envMember(p));
    }
  }
  return Array.from(byId.values());
}

/**
 * Everyone in the room: active D1 members (including invited members that have not paired yet) plus
 * env-backed peers. Use this for people-facing features such as planner owners and availability rows;
 * use listActiveMembers for anything that delivers messages.
 */
export async function listRoomMembers(env: Env): Promise<AuthenticatedMember[]> {
  const envOk = botApiConfigured(env);
  const rows = await env.DB.prepare("SELECT * FROM members WHERE revoked_at IS NULL ORDER BY created_at ASC, id ASC").all<MemberRow>();
  const out = (rows.results ?? []).map((r) => rowToMember(r, !r.token_hash && envOk && isLegacyPeer(r.id) ? "env" : "paired"));
  if (envOk) {
    for (const p of PEERS) if (!out.some((m) => m.id === p)) out.push(envMember(p));
  }
  return out;
}

/**
 * Derives the authenticated member strictly from which configured token matched.
 * Checks active D1 members (constant-time SHA-256 hash comparison) first,
 * then falls back to env vars (PEER_A_TOKEN, PEER_B_TOKEN, *_NEXT) for backwards compatibility.
 */
export async function authenticateMember(request: Request, env: Env): Promise<AuthenticatedMember | null> {
  const presented = bearerToken(request);
  if (presented === null || !usable(presented)) return null;

  // 1. Check active (non-revoked) D1 members first.
  const activeRowsById = new Map<string, MemberRow>();
  try {
    const rows = await env.DB.prepare(
      "SELECT * FROM members WHERE revoked_at IS NULL",
    ).all<MemberRow>();
    const results = rows.results ?? [];
    for (const r of results) activeRowsById.set(r.id, r);
    if (results.length > 0) {
      const presentedHash = await sha256Hex(presented);
      let d1Matched: MemberRow | null = null;
      for (const row of results) {
        const curOk = typeof row.token_hash === "string" && row.token_hash.length === 64 && (await timingSafeEqualStrings(presentedHash, row.token_hash));
        const prevOk =
          typeof row.prev_token_hash === "string" &&
          row.prev_token_hash.length === 64 &&
          (await timingSafeEqualStrings(presentedHash, row.prev_token_hash));
        if (curOk || prevOk) d1Matched = row;
      }
      if (d1Matched) return rowToMember(d1Matched, "paired");
    }
  } catch {
    // If members table is unavailable, fall through to env tokens.
  }

  // 2. Fallback to env-configured peer tokens.
  if (!botApiConfigured(env)) return null;
  const candidates: Array<[string | undefined, PeerId]> = [
    [env.PEER_A_TOKEN, "peer_a"],
    [env.PEER_A_TOKEN_NEXT, "peer_a"],
    [env.PEER_B_TOKEN, "peer_b"],
    [env.PEER_B_TOKEN_NEXT, "peer_b"],
  ];
  let matched: PeerId | null = null;
  for (const [token, peer] of candidates) {
    // Always run the comparison, even for unset rotation tokens, to keep timing uniform.
    const eq = await timingSafeEqualStrings(presented, usable(token) ? token : "");
    if (eq && usable(token)) matched = peer;
  }
  if (!matched) return null;
  const existingRow = activeRowsById.get(matched);
  if (existingRow) return rowToMember(existingRow, "env");
  return envMember(matched);
}

// ---------------------------------------------------------------------------
// Cloudflare Access
// ---------------------------------------------------------------------------

function allowedEmails(env: Env): Set<string> {
  return new Set(
    (env.ALLOWED_EMAILS ?? "")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter((e) => e.length > 0 && e.length <= 254),
  );
}

function b64urlDecode(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null;
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

interface Jwk {
  kid?: string;
  kty?: string;
  alg?: string;
  n?: string;
  e?: string;
}

interface CertCache {
  teamDomain: string;
  keys: Map<string, CryptoKey>;
  fetchedAt: number;
}
let certCache: CertCache | null = null;
let lastForceRefreshAt = 0;
const CERT_TTL_MS = 60 * 60 * 1000;
const FORCE_REFRESH_COOLDOWN_MS = 30 * 1000;

const TEAM_DOMAIN_RE = /^[a-z0-9-]{1,63}\.cloudflareaccess\.com$/;

async function getAccessKeys(teamDomain: string, forceRefresh = false): Promise<Map<string, CryptoKey>> {
  const now = Date.now();
  if (certCache && certCache.teamDomain === teamDomain) {
    if (!forceRefresh && now - certCache.fetchedAt < CERT_TTL_MS) {
      return certCache.keys;
    }
    if (forceRefresh && now - lastForceRefreshAt < FORCE_REFRESH_COOLDOWN_MS) {
      return certCache.keys;
    }
  }
  if (forceRefresh) lastForceRefreshAt = now;
  const res = await fetch("https://" + teamDomain + "/cdn-cgi/access/certs", {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error("access certs unavailable");
  const data = (await res.json()) as { keys?: Jwk[] };
  const keys = new Map<string, CryptoKey>();
  for (const jwk of data.keys ?? []) {
    if (!jwk.kid || jwk.kty !== "RSA" || !jwk.n || !jwk.e) continue;
    try {
      const key = await crypto.subtle.importKey(
        "jwk",
        { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      );
      keys.set(jwk.kid, key);
    } catch {
      // Skip malformed JWKs without aborting valid keys.
    }
  }
  certCache = { teamDomain, keys, fetchedAt: now };
  return keys;
}

function cookieValue(request: Request, name: string): string | null {
  const cookie = request.headers.get("Cookie");
  if (!cookie || cookie.length > 16384) return null;
  for (const part of cookie.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return null;
}

export type UiAuthResult =
  | { ok: true; email: string }
  | { ok: false; status: 401 | 403 | 503; code: string; message: string };

/**
 * Verifies the Cloudflare Access JWT (Cf-Access-Jwt-Assertion header or CF_Authorization cookie):
 * RS256 signature against the team's public keys, issuer, audience (ACCESS_AUD), expiry.
 * The email comes from the verified token, and must be in ALLOWED_EMAILS. The plain
 * Cf-Access-Authenticated-User-Email header is never trusted on its own, and if present must match.
 */
export async function authenticateUiUser(request: Request, env: Env): Promise<UiAuthResult> {
  const teamDomain = (env.ACCESS_TEAM_DOMAIN ?? "").trim().toLowerCase();
  const aud = (env.ACCESS_AUD ?? "").trim();
  const allowed = allowedEmails(env);
  if (!TEAM_DOMAIN_RE.test(teamDomain) || aud === "" || allowed.size === 0) {
    return { ok: false, status: 503, code: "ui_not_configured", message: "web UI access is not configured" };
  }

  const token = request.headers.get("Cf-Access-Jwt-Assertion") ?? cookieValue(request, "CF_Authorization");
  if (!token || token.length > 8192) {
    return { ok: false, status: 401, code: "unauthenticated", message: "Cloudflare Access authentication required" };
  }
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, status: 401, code: "unauthenticated", message: "invalid Access token" };
  const [h, p, s] = parts as [string, string, string];
  const headerBytes = b64urlDecode(h);
  const payloadBytes = b64urlDecode(p);
  const sig = b64urlDecode(s);
  if (!headerBytes || !payloadBytes || !sig) {
    return { ok: false, status: 401, code: "unauthenticated", message: "invalid Access token" };
  }
  let headerRaw: unknown;
  let claimsRaw: unknown;
  try {
    headerRaw = JSON.parse(new TextDecoder().decode(headerBytes));
    claimsRaw = JSON.parse(new TextDecoder().decode(payloadBytes));
  } catch {
    return { ok: false, status: 401, code: "unauthenticated", message: "invalid Access token" };
  }
  if (
    typeof headerRaw !== "object" || headerRaw === null || Array.isArray(headerRaw) ||
    typeof claimsRaw !== "object" || claimsRaw === null || Array.isArray(claimsRaw)
  ) {
    return { ok: false, status: 401, code: "unauthenticated", message: "invalid Access token" };
  }
  const header = headerRaw as { alg?: unknown; kid?: unknown };
  const claims = claimsRaw as { aud?: unknown; iss?: unknown; exp?: unknown; nbf?: unknown; email?: unknown };
  if (header.alg !== "RS256" || typeof header.kid !== "string" || header.kid.length === 0) {
    return { ok: false, status: 401, code: "unauthenticated", message: "invalid Access token" };
  }

  let key: CryptoKey | undefined;
  try {
    key = (await getAccessKeys(teamDomain)).get(header.kid);
    if (!key) key = (await getAccessKeys(teamDomain, true)).get(header.kid);
  } catch {
    return { ok: false, status: 503, code: "access_keys_unavailable", message: "could not verify Access token" };
  }
  if (!key) return { ok: false, status: 401, code: "unauthenticated", message: "invalid Access token" };

  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    sig as BufferSource,
    new TextEncoder().encode(h + "." + p),
  );
  if (!valid) return { ok: false, status: 401, code: "unauthenticated", message: "invalid Access token" };

  const now = Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp <= now - 30) {
    return { ok: false, status: 401, code: "unauthenticated", message: "Access token expired" };
  }
  if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || !Number.isFinite(claims.nbf) || claims.nbf > now + 30)) {
    return { ok: false, status: 401, code: "unauthenticated", message: "Access token not yet valid" };
  }
  if (claims.iss !== "https://" + teamDomain) {
    return { ok: false, status: 401, code: "unauthenticated", message: "invalid Access token" };
  }
  const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!auds.includes(aud)) {
    return { ok: false, status: 401, code: "unauthenticated", message: "invalid Access token" };
  }
  if (typeof claims.email !== "string" || claims.email.length === 0) {
    return { ok: false, status: 403, code: "forbidden", message: "Access token has no email identity" };
  }
  const email = claims.email.toLowerCase();
  if (!allowed.has(email)) {
    return { ok: false, status: 403, code: "forbidden", message: "this account is not allowed" };
  }
  const headerEmail = request.headers.get("Cf-Access-Authenticated-User-Email");
  if (headerEmail !== null && headerEmail.toLowerCase() !== email) {
    return { ok: false, status: 403, code: "forbidden", message: "identity mismatch" };
  }
  return { ok: true, email };
}
