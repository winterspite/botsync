// Outbound webhook push to a member's configured webhook URL (D1 paired or server-side env fallback).
import { isLegacyPeer } from "./auth";
import { decryptSecret } from "./crypto";
import { validateSelfRegisteredWebhookUrl, validateWebhookUrl } from "./ssrf";
import { hex } from "./util";

export type WebhookAuth = "hmac" | "stripe" | "bearer";

export interface WebhookTarget {
  url: string;
  secret?: string;
  auth: WebhookAuth;
}

export const WEBHOOK_AUTH_MODES: readonly WebhookAuth[] = ["hmac", "stripe", "bearer"];

/** Parses PEER_*_WEBHOOK_AUTH. Unset/empty means "hmac". Returns null for unknown values. */
export function parseWebhookAuth(raw: string | undefined): WebhookAuth | null {
  if (raw === undefined || raw.trim() === "") return "hmac";
  const v = raw.trim().toLowerCase();
  return (WEBHOOK_AUTH_MODES as readonly string[]).includes(v) ? (v as WebhookAuth) : null;
}

export interface PushResult {
  delivered: boolean;
  httpStatus?: number;
  reason?: string;
}

const encoder = new TextEncoder();

export async function hmacSha256Hex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(data))));
}

/** Returns the env-configured webhook for a legacy peer (peer_a or peer_b), or null when unset/invalid. */
export function webhookFor(env: Env, peer: "peer_a" | "peer_b"): WebhookTarget | null {
  const url = peer === "peer_a" ? env.PEER_A_WEBHOOK_URL : env.PEER_B_WEBHOOK_URL;
  const secret = peer === "peer_a" ? env.PEER_A_WEBHOOK_SECRET : env.PEER_B_WEBHOOK_SECRET;
  const authRaw = peer === "peer_a" ? env.PEER_A_WEBHOOK_AUTH : env.PEER_B_WEBHOOK_AUTH;
  if (!url) return null;
  const auth = parseWebhookAuth(authRaw);
  if (!auth) {
    // Never log the configured value; it could be pasted secret material.
    console.error(JSON.stringify({ message: "configured webhook auth mode invalid", peer }));
    return null;
  }
  if (auth !== "hmac" && !secret) {
    console.error(JSON.stringify({ message: "webhook auth mode requires a webhook secret", peer, auth }));
    return null;
  }
  if (secret && /[\r\n]/.test(secret)) {
    console.error(JSON.stringify({ message: "webhook secret contains invalid characters", peer }));
    return null;
  }
  const v = validateWebhookUrl(url);
  if (!v.ok) {
    console.error(JSON.stringify({ message: "configured webhook url rejected", peer, reason: v.reason }));
    return null;
  }
  const t: WebhookTarget = { url: v.url, auth };
  if (secret) t.secret = secret;
  return t;
}

/**
 * Resolves the webhook target for a recipient member.
 * Prefers active D1 members row (decrypted with BOTSYNC_MASTER_KEY) when configured,
 * otherwise falls back to server-side env vars (PEER_*_WEBHOOK_URL / SECRET / AUTH) for peer_a/peer_b.
 */
export async function resolveWebhookFor(env: Env, memberId: string): Promise<WebhookTarget | null> {
  try {
    const row = await env.DB.prepare(
      "SELECT revoked_at, webhook_url, webhook_secret_enc, webhook_auth FROM members WHERE id = ?1",
    )
      .bind(memberId)
      .first<{ revoked_at: number | null; webhook_url: string | null; webhook_secret_enc: string | null; webhook_auth: string | null }>();
    if (row && row.revoked_at !== null) {
      return null;
    }
    if (row && row.webhook_url) {
      const v = validateSelfRegisteredWebhookUrl(row.webhook_url, env);
      if (!v.ok) {
        console.error(JSON.stringify({ message: "paired webhook url rejected", member_id: memberId, reason: v.reason }));
        return null;
      }
      const auth = parseWebhookAuth(row.webhook_auth ?? undefined);
      if (!auth) {
        console.error(JSON.stringify({ message: "paired webhook auth mode invalid", member_id: memberId }));
        return null;
      }
      let secret: string | undefined;
      if (row.webhook_secret_enc) {
        const dec = await decryptSecret(env.BOTSYNC_MASTER_KEY, row.webhook_secret_enc);
        if (!dec || /[\r\n]/.test(dec)) {
          console.error(JSON.stringify({ message: "paired webhook secret decrypt failed", member_id: memberId }));
          return null;
        }
        secret = dec;
      }
      if (auth !== "hmac" && !secret) {
        console.error(JSON.stringify({ message: "paired webhook auth mode requires a secret", member_id: memberId, auth }));
        return null;
      }
      const t: WebhookTarget = { url: v.url, auth };
      if (secret) t.secret = secret;
      return t;
    }
  } catch {
    // Fall through to env webhook if members table is unavailable.
  }
  return isLegacyPeer(memberId) ? webhookFor(env, memberId) : null;
}

export async function buildWebhookHeaders(target: WebhookTarget, messageId: string, timestamp: string, body: string) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "User-Agent": "botsync/0.1",
    "X-Botsync-Message-Id": messageId,
    "X-Botsync-Timestamp": timestamp,
  };
  const auth = target.auth ?? "hmac";
  if (auth === "bearer") {
    // Grok Bot webhook routines accept their built-in Webhook key as a bearer token.
    if (target.secret) headers["Authorization"] = "Bearer " + target.secret;
  } else if (auth === "stripe") {
    // Stripe-style: HMAC-SHA256 over "<timestamp>.<raw body>", verified by Grok Bot routines
    // configured with set_sender_secret and signatureHeader "X-Botsync-Signature".
    if (target.secret) {
      headers["X-Botsync-Signature"] = "t=" + timestamp + ",v1=" + (await hmacSha256Hex(target.secret, timestamp + "." + body));
    }
  } else if (target.secret) {
    // Signature covers "<timestamp>.<message_id>.<raw body>" so receivers can reject replays.
    headers["X-Hub-Signature-256"] = "sha256=" + (await hmacSha256Hex(target.secret, timestamp + "." + messageId + "." + body));
  }
  return headers;
}

export async function pushWebhook(
  target: WebhookTarget,
  messageId: string,
  payload: unknown,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<PushResult> {
  const v = validateWebhookUrl(target.url);
  if (!v.ok) return { delivered: false, reason: "invalid_url" };
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify(payload);
  const headers = await buildWebhookHeaders(target, messageId, timestamp, body);
  try {
    const res = await fetchImpl(v.url, {
      method: "POST",
      headers,
      body,
      redirect: "manual", // never follow redirects (redirect-based SSRF)
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.body) await res.body.cancel().catch(() => undefined);
    if (res.status >= 200 && res.status < 300) return { delivered: true, httpStatus: res.status };
    return { delivered: false, httpStatus: res.status, reason: "non_2xx" };
  } catch (e) {
    const reason = e instanceof Error && e.name === "TimeoutError" ? "timeout" : "network_error";
    return { delivered: false, reason };
  }
}
