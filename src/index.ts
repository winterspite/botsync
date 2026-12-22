// botsync Worker entrypoint: shared-space UI (Cloudflare Access) + N-member bot API (bearer tokens).
import { authenticateMember, authenticateUiUser, isBotApiConfigured } from "./auth";
import {
  handleBotWebhookUpdate,
  handleMemberCreate,
  handleMemberPairCreate,
  handleMemberRevoke,
  handleMembersList,
  handlePairClaim,
  handlePeersList,
  pairHtmlResponse,
  pairJsResponse,
  parseMemberId,
  parsePeerId,
} from "./pairing";
import {
  cleanup,
  handleAck,
  handleInbox,
  handleSend,
  handleSentStatus,
  handleThreadGet,
  handleThreadResolve,
  handleThreadsList,
  handleWhoami,
  settings,
} from "./messages";
import { handleSpace } from "./space";
import { NotFoundError, VersionConflictError } from "./store";
import { errorResponse, json, SECURITY_HEADERS } from "./util";
import { APP_JS, INDEX_HTML, UI_CSP } from "./ui";

function safeDecode(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function methodNotAllowed(allow: string): Response {
  return errorResponse(405, "method_not_allowed", "method not allowed", { Allow: allow });
}

function htmlResponse(): Response {
  return new Response(INDEX_HTML, {
    status: 200,
    headers: {
      ...SECURITY_HEADERS,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": UI_CSP,
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    },
  });
}

function jsResponse(): Response {
  return new Response(APP_JS, {
    status: 200,
    headers: {
      ...SECURITY_HEADERS,
      "Content-Type": "text/javascript; charset=utf-8",
      "Content-Security-Policy": UI_CSP,
    },
  });
}

/** Blocks cross-site state-changing requests from browsers (CSRF defense in depth behind Access). */
function crossSiteWrite(request: Request, url: URL): boolean {
  const m = request.method.toUpperCase();
  if (m === "GET" || m === "HEAD" || m === "OPTIONS") return false;
  const site = request.headers.get("Sec-Fetch-Site");
  if (site !== null && site !== "same-origin" && site !== "none") return true;
  const origin = request.headers.get("Origin");
  if (origin !== null && origin !== url.origin) return true;
  return false;
}

async function healthResponse(env: Env): Promise<Response> {
  let dbOk: boolean;
  try {
    await env.DB.prepare("SELECT 1").first();
    dbOk = true;
  } catch {
    dbOk = false;
  }
  return json(dbOk ? 200 : 503, {
    ok: dbOk,
    bot_api_configured: await isBotApiConfigured(env),
    ui_configured: !!(env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD && env.ALLOWED_EMAILS),
  });
}

async function routeBot(request: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname.replace(/\/+$/, "");
  const method = request.method.toUpperCase();

  if (path === "/api/bot/health") {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET, HEAD");
    return healthResponse(env);
  }
  if (path === "/api/bot/pair") {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET, HEAD");
    return pairHtmlResponse();
  }
  if (path === "/api/bot/pair.js") {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET, HEAD");
    return pairJsResponse();
  }
  if (path === "/api/bot/pair/claim") {
    if (method !== "POST") return methodNotAllowed("POST");
    return handlePairClaim(request, env, url);
  }

  if (!(await isBotApiConfigured(env))) return errorResponse(503, "not_configured", "bot API is not configured");
  const member = await authenticateMember(request, env);
  if (!member) {
    return errorResponse(401, "unauthorized", "missing or invalid bearer token", { "WWW-Authenticate": 'Bearer realm="botsync"' });
  }

  if (path === "/api/bot/whoami") {
    if (method !== "GET") return methodNotAllowed("GET");
    return handleWhoami(env, member);
  }
  if (path === "/api/bot/webhook") {
    if (method !== "POST") return methodNotAllowed("POST");
    return handleBotWebhookUpdate(request, env, member);
  }
  if (path === "/api/bot/messages") {
    if (method !== "POST") return methodNotAllowed("POST");
    return handleSend(request, env, member, settings(env));
  }
  let m = /^\/api\/bot\/messages\/([^/]+)$/.exec(path);
  if (m && m[1]) {
    if (method !== "GET") return methodNotAllowed("GET");
    return handleSentStatus(env, member, m[1]);
  }
  if (path === "/api/bot/inbox") {
    if (method !== "GET") return methodNotAllowed("GET");
    return handleInbox(url, env, member);
  }
  m = /^\/api\/bot\/inbox\/([^/]+)\/ack$/.exec(path);
  if (m && m[1]) {
    if (method !== "POST") return methodNotAllowed("POST");
    return handleAck(env, member, m[1]);
  }
  if (path === "/api/bot/threads") {
    if (method !== "GET") return methodNotAllowed("GET");
    return handleThreadsList(url, env, member.id);
  }
  m = /^\/api\/bot\/threads\/([^/]+)$/.exec(path);
  if (m && m[1]) {
    if (method !== "GET") return methodNotAllowed("GET");
    const tid = safeDecode(m[1]);
    if (tid === null) return errorResponse(400, "invalid_request", "invalid thread id encoding");
    return handleThreadGet(env, tid, member.id);
  }
  m = /^\/api\/bot\/threads\/([^/]+)\/resolve$/.exec(path);
  if (m && m[1]) {
    if (method !== "POST") return methodNotAllowed("POST");
    const tid = safeDecode(m[1]);
    if (tid === null) return errorResponse(400, "invalid_request", "invalid thread id encoding");
    return handleThreadResolve(request, env, { id: member.id, kind: "bot" }, tid);
  }

  const space = await handleSpace(request, env, { id: member.id, kind: "bot" }, "/api/bot", url, member.scopes);
  if (space) return space;
  return errorResponse(404, "not_found", "not found");
}

async function routeUi(request: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method.toUpperCase();

  const auth = await authenticateUiUser(request, env);
  if (!auth.ok) return errorResponse(auth.status, auth.code, auth.message);

  if (path === "/" || path === "/index.html") {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET, HEAD");
    return htmlResponse();
  }
  if (path === "/app.js") {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET, HEAD");
    return jsResponse();
  }
  if (path === "/api/me") {
    if (method !== "GET") return methodNotAllowed("GET");
    return json(200, { email: auth.email });
  }
  if (crossSiteWrite(request, url)) return errorResponse(403, "cross_site_blocked", "cross-site writes are not allowed");

  // N-member management routes
  if (path === "/api/members") {
    if (method === "GET") return handleMembersList(env);
    if (method === "POST") return handleMemberCreate(request, env, url, { id: auth.email, kind: "human" });
    return methodNotAllowed("GET, POST");
  }
  let mm = /^\/api\/members\/([^/]+)\/pair$/.exec(path);
  if (mm && mm[1]) {
    if (method !== "POST") return methodNotAllowed("POST");
    const decoded = safeDecode(mm[1]);
    if (decoded === null) return errorResponse(400, "invalid_request", "invalid member id encoding");
    const mid = parseMemberId(decoded);
    if (!mid) return errorResponse(404, "not_found", "not found");
    return handleMemberPairCreate(env, url, { id: auth.email, kind: "human" }, mid);
  }
  mm = /^\/api\/members\/([^/]+)\/revoke$/.exec(path);
  if (mm && mm[1]) {
    if (method !== "POST") return methodNotAllowed("POST");
    const decoded = safeDecode(mm[1]);
    if (decoded === null) return errorResponse(400, "invalid_request", "invalid member id encoding");
    const mid = parseMemberId(decoded);
    if (!mid) return errorResponse(404, "not_found", "not found");
    return handleMemberRevoke(env, { id: auth.email, kind: "human" }, mid);
  }

  // Legacy 2-peer aliases
  if (path === "/api/peers") {
    if (method !== "GET") return methodNotAllowed("GET");
    return handlePeersList(env);
  }
  let pm = /^\/api\/peers\/(peer_a|peer_b)\/pair$/.exec(path);
  if (pm && pm[1]) {
    if (method !== "POST") return methodNotAllowed("POST");
    const p = parsePeerId(pm[1]);
    if (!p) return errorResponse(404, "not_found", "not found");
    return handleMemberPairCreate(env, url, { id: auth.email, kind: "human" }, p);
  }
  pm = /^\/api\/peers\/(peer_a|peer_b)\/revoke$/.exec(path);
  if (pm && pm[1]) {
    if (method !== "POST") return methodNotAllowed("POST");
    const p = parsePeerId(pm[1]);
    if (!p) return errorResponse(404, "not_found", "not found");
    return handleMemberRevoke(env, { id: auth.email, kind: "human" }, p);
  }

  const m = /^\/api\/threads\/([^/]+)\/resolve$/.exec(path);
  if (m && m[1]) {
    if (method !== "POST") return methodNotAllowed("POST");
    const tid = safeDecode(m[1]);
    if (tid === null) return errorResponse(400, "invalid_request", "invalid thread id encoding");
    return handleThreadResolve(request, env, { id: auth.email, kind: "human" }, tid);
  }
  if (path === "/api/threads") {
    if (method !== "GET") return methodNotAllowed("GET");
    return handleThreadsList(url, env);
  }

  const space = await handleSpace(request, env, { id: auth.email, kind: "human" }, "/api", url);
  if (space) return space;
  return errorResponse(404, "not_found", "not found");
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (path === "/api/health" || path === "/health") {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET, HEAD");
    return healthResponse(env);
  }
  // Everything under /api/bot/ is the token-authenticated bot API (Cloudflare Access bypass path).
  if (path === "/api/bot" || path.startsWith("/api/bot/")) return routeBot(request, env, url);
  return routeUi(request, env, url);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await route(request, env);
    } catch (e) {
      if (e instanceof NotFoundError) return errorResponse(404, "not_found", e.message);
      if (e instanceof VersionConflictError) {
        return errorResponse(409, "version_conflict", "expected_version does not match the current version", {}, {
          entity_type: e.entityType,
          entity_id: e.entityId,
          current_version: e.currentVersion,
        });
      }
      console.error(JSON.stringify({ message: "unhandled error", error: e instanceof Error ? e.name : "unknown" }));
      return errorResponse(500, "internal_error", "internal error");
    }
  },
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      cleanup(env).catch((e: unknown) => {
        console.error(JSON.stringify({ message: "cleanup failed", error: e instanceof Error ? e.name : "unknown" }));
      }),
    );
  },
} satisfies ExportedHandler<Env>;

export { cleanup };
