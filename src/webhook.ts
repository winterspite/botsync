// Outbound webhook push to the other peer's server-side configured webhook URL.
import { validateWebhookUrl } from "./ssrf";
import { hex } from "./util";

export interface WebhookTarget {
  url: string;
  secret?: string;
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

/** Returns the configured webhook for a recipient peer, or null when unset/invalid. */
export function webhookFor(env: Env, peer: "peer_a" | "peer_b"): WebhookTarget | null {
  const url = peer === "peer_a" ? env.PEER_A_WEBHOOK_URL : env.PEER_B_WEBHOOK_URL;
  const secret = peer === "peer_a" ? env.PEER_A_WEBHOOK_SECRET : env.PEER_B_WEBHOOK_SECRET;
  if (!url) return null;
  const v = validateWebhookUrl(url);
  if (!v.ok) {
    console.error(JSON.stringify({ message: "configured webhook url rejected", peer, reason: v.reason }));
    return null;
  }
  const t: WebhookTarget = { url: v.url };
  if (secret) t.secret = secret;
  return t;
}

export async function buildWebhookHeaders(target: WebhookTarget, messageId: string, timestamp: string, body: string) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "User-Agent": "botsync/0.1",
    "X-Botsync-Message-Id": messageId,
    "X-Botsync-Timestamp": timestamp,
  };
  if (target.secret) {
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
