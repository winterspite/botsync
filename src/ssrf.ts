// SSRF-safe validation for outbound webhook URLs.

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".intranet",
  ".lan",
  ".home",
  ".corp",
  ".home.arpa",
];

export const DEFAULT_WEBHOOK_ALLOWED_HOSTS = "api2.cursor.sh";

/**
 * Parses WEBHOOK_ALLOWED_HOSTS into a set of lowercased exact hostnames.
 * Defaults to "api2.cursor.sh" when unset or blank.
 */
export function allowedWebhookHosts(env: Env): Set<string> {
  const raw = env.WEBHOOK_ALLOWED_HOSTS && env.WEBHOOK_ALLOWED_HOSTS.trim() !== ""
    ? env.WEBHOOK_ALLOWED_HOSTS
    : DEFAULT_WEBHOOK_ALLOWED_HOSTS;
  return new Set(
    raw
      .split(",")
      .map((h) => h.trim().toLowerCase().replace(/\.$/, ""))
      .filter((h) => h.length > 0 && h.length <= 253 && /^[a-z0-9.-]+$/.test(h) && h.includes(".")),
  );
}

/**
 * Only https URLs with a public DNS hostname are allowed: no credentials, no IP literals
 * (dotted, decimal, hex or IPv6), no localhost/internal names, port 443 only, no fragments.
 */
export function validateWebhookUrl(raw: unknown): { ok: true; url: string } | { ok: false; reason: string } {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) {
    return { ok: false, reason: "webhook url must be a non-empty string" };
  }
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, reason: "webhook url is not a valid URL" };
  }
  if (u.protocol !== "https:") return { ok: false, reason: "webhook url must use https" };
  if (u.username !== "" || u.password !== "") return { ok: false, reason: "webhook url must not contain credentials" };
  if (u.port !== "" && u.port !== "443") return { ok: false, reason: "webhook url must use port 443" };
  if (u.hash !== "") return { ok: false, reason: "webhook url must not contain a fragment" };
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (host.length === 0 || host.length > 253) return { ok: false, reason: "webhook host is invalid" };
  if (host.startsWith("[")) return { ok: false, reason: "webhook host must not be an IP literal" };
  if (/^[\d.]+$/.test(host) || /^0x[0-9a-f.]+$/.test(host)) {
    return { ok: false, reason: "webhook host must not be an IP literal" };
  }
  if (!host.includes(".")) return { ok: false, reason: "webhook host must be a fully qualified public hostname" };
  if (host === "localhost" || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    return { ok: false, reason: "webhook host must not be a local or internal name" };
  }
  if (!/^[a-z0-9.-]+$/.test(host) || host.includes("..") || host.startsWith("-") || host.startsWith(".")) {
    return { ok: false, reason: "webhook host is invalid" };
  }
  return { ok: true, url: u.toString() };
}

/**
 * Validates a bot self-registered webhook URL: must pass SSRF validation AND match
 * an exact hostname in WEBHOOK_ALLOWED_HOSTS (default: api2.cursor.sh).
 */
export function validateSelfRegisteredWebhookUrl(
  raw: unknown,
  env: Env,
): { ok: true; url: string } | { ok: false; reason: string } {
  const v = validateWebhookUrl(raw);
  if (!v.ok) return v;
  const host = new URL(v.url).hostname.toLowerCase().replace(/\.$/, "");
  if (!allowedWebhookHosts(env).has(host)) {
    return { ok: false, reason: "webhook host is not in WEBHOOK_ALLOWED_HOSTS" };
  }
  return v;
}
