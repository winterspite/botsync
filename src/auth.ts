// Authentication: bot bearer tokens and Cloudflare Access identity for the web UI.
import { sha256Hex, timingSafeEqualStrings } from "./util";

export type PeerId = "peer_a" | "peer_b";
export const PEERS: readonly PeerId[] = ["peer_a", "peer_b"];

export function otherPeer(p: PeerId): PeerId {
  return p === "peer_a" ? "peer_b" : "peer_a";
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

/** True if either env peer tokens are configured OR at least one active paired credential exists in D1. */
export async function isBotApiConfigured(env: Env): Promise<boolean> {
  if (botApiConfigured(env)) return true;
  try {
    const row = await env.DB.prepare(
      "SELECT 1 AS ok FROM peer_credentials WHERE revoked_at IS NULL AND token_hash != '' LIMIT 1",
    ).first<{ ok: number }>();
    return row !== null;
  } catch {
    return false;
  }
}

/**
 * Derives the peer identity strictly from which configured token matched.
 * Checks active D1 peer_credentials (constant-time SHA-256 hash comparison) first,
 * then falls back to env vars (PEER_A_TOKEN, PEER_B_TOKEN, *_NEXT) for backwards compatibility.
 */
export async function authenticatePeer(request: Request, env: Env): Promise<PeerId | null> {
  const presented = bearerToken(request);
  if (presented === null || !usable(presented)) return null;

  // 1. Check active (non-revoked) D1 peer_credentials first.
  try {
    const rows = await env.DB.prepare(
      "SELECT peer, token_hash, prev_token_hash FROM peer_credentials WHERE revoked_at IS NULL",
    ).all<{ peer: PeerId; token_hash: string; prev_token_hash: string | null }>();
    if (rows.results.length > 0) {
      const presentedHash = await sha256Hex(presented);
      let d1Matched: PeerId | null = null;
      for (const row of rows.results) {
        const curOk = row.token_hash.length === 64 && (await timingSafeEqualStrings(presentedHash, row.token_hash));
        const prevOk =
          typeof row.prev_token_hash === "string" &&
          row.prev_token_hash.length === 64 &&
          (await timingSafeEqualStrings(presentedHash, row.prev_token_hash));
        if (curOk || prevOk) d1Matched = row.peer;
      }
      if (d1Matched) return d1Matched;
    }
  } catch {
    // If peer_credentials table is unavailable, fall through to env tokens.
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
  return matched;
}

// ---------------------------------------------------------------------------
// Cloudflare Access
// ---------------------------------------------------------------------------

export function allowedEmails(env: Env): Set<string> {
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
const CERT_TTL_MS = 60 * 60 * 1000;

const TEAM_DOMAIN_RE = /^[a-z0-9-]{1,63}\.cloudflareaccess\.com$/;

async function getAccessKeys(teamDomain: string, forceRefresh = false): Promise<Map<string, CryptoKey>> {
  const now = Date.now();
  if (!forceRefresh && certCache && certCache.teamDomain === teamDomain && now - certCache.fetchedAt < CERT_TTL_MS) {
    return certCache.keys;
  }
  const res = await fetch("https://" + teamDomain + "/cdn-cgi/access/certs", {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error("access certs unavailable");
  const data = (await res.json()) as { keys?: Jwk[] };
  const keys = new Map<string, CryptoKey>();
  for (const jwk of data.keys ?? []) {
    if (!jwk.kid || jwk.kty !== "RSA" || !jwk.n || !jwk.e) continue;
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    keys.set(jwk.kid, key);
  }
  certCache = { teamDomain, keys, fetchedAt: now };
  return keys;
}

/** Test hook: clears the cached Access signing keys. */
export function resetAccessKeyCache(): void {
  certCache = null;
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
  let header: { alg?: string; kid?: string };
  let claims: { aud?: unknown; iss?: unknown; exp?: unknown; nbf?: unknown; email?: unknown };
  try {
    header = JSON.parse(new TextDecoder().decode(headerBytes));
    claims = JSON.parse(new TextDecoder().decode(payloadBytes));
  } catch {
    return { ok: false, status: 401, code: "unauthenticated", message: "invalid Access token" };
  }
  if (header.alg !== "RS256" || typeof header.kid !== "string") {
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
  if (typeof claims.exp !== "number" || claims.exp <= now - 30) {
    return { ok: false, status: 401, code: "unauthenticated", message: "Access token expired" };
  }
  if (typeof claims.nbf === "number" && claims.nbf > now + 30) {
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
