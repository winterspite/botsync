// Shared helpers: responses, constant-time comparison, bounded body reads.

export const SECURITY_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
};

export function json(status: number, body: unknown, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8", ...extraHeaders },
  });
}

export function errorResponse(
  status: number,
  code: string,
  message: string,
  extraHeaders: Record<string, string> = {},
  details?: unknown,
): Response {
  const error: Record<string, unknown> = { code, message };
  if (details !== undefined) error.details = details;
  return json(status, { error }, extraHeaders);
}

const encoder = new TextEncoder();

/**
 * Constant-time string comparison. Both inputs are hashed with SHA-256 first so the
 * comparison always runs over fixed-length buffers and does not leak length.
 */
export async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}

export async function sha256Hex(input: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(input))));
}

export function hex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

export type BodyReadResult =
  | { ok: true; text: string }
  | { ok: false; reason: "too_large" | "invalid_utf8" };

/** Reads a request body with a hard byte cap, without trusting Content-Length. */
export async function readBodyLimited(request: Request, maxBytes: number): Promise<BodyReadResult> {
  const declared = request.headers.get("Content-Length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    return { ok: false, reason: "too_large" };
  }
  if (!request.body) return { ok: true, text: "" };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, reason: "too_large" };
      }
      chunks.push(value);
    }
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    buf.set(c, offset);
    offset += c.byteLength;
  }
  try {
    return { ok: true, text: new TextDecoder("utf-8", { fatal: true }).decode(buf) };
  } catch {
    return { ok: false, reason: "invalid_utf8" };
  }
}

export function byteLength(s: string): number {
  return encoder.encode(s).byteLength;
}

/** Parses an integer env var, falling back to a default when missing or out of bounds. */
export function intSetting(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

export const iso = (ms: number | null | undefined): string | null =>
  ms === null || ms === undefined ? null : new Date(ms).toISOString();

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function methodNotAllowed(allow: string): Response {
  return errorResponse(405, "method_not_allowed", "method not allowed", { Allow: allow });
}

/**
 * Parses a `limit` query parameter: returns `fallback` when absent, the integer when it is
 * 1..max, or null when invalid.
 */
export function parseLimit(raw: string | null, fallback: number, max: number): number | null {
  if (raw === null) return fallback;
  if (!/^\d{1,3}$/.test(raw) || Number(raw) < 1 || Number(raw) > max) return null;
  return Number(raw);
}

/** Response for a static HTML page served under the UI's strict CSP. */
export function htmlResponse(html: string, csp: string): Response {
  return new Response(html, {
    status: 200,
    headers: {
      ...SECURITY_HEADERS,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": csp,
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    },
  });
}

/** Response for a static JavaScript asset served under the UI's strict CSP. */
export function jsResponse(js: string, csp: string): Response {
  return new Response(js, {
    status: 200,
    headers: {
      ...SECURITY_HEADERS,
      "Content-Type": "text/javascript; charset=utf-8",
      "Content-Security-Policy": csp,
    },
  });
}
