// botsync Worker entrypoint: shared-space UI (Cloudflare Access) + N-member bot API (bearer tokens).
import { handleApprovalDecision, handleApprovalsList } from "./approvals";
import { authenticateMember, authenticateUiUser, isBotApiConfigured } from "./auth";
import {
  handleBotWebhookUpdate,
  handleMemberCreate,
  handleMemberPairCreate,
  handleMemberRevoke,
  handleMembersList,
  handlePairClaim,
  handlePeersList,
  PAIR_HTML,
  PAIR_JS,
  parseMemberId,
  parsePeerId,
} from "./pairing";
import { handleBatch } from "./batch";
import { handleCalendar } from "./calendar";
import { handleCoordination } from "./coordination";
import { handleMeals } from "./meals";
import {
  cleanup,
  dispatchDue,
  handleAck,
  handleInbox,
  handleScheduledCancel,
  handleScheduledList,
  handleSend,
  handleSentStatus,
  handleThreadGet,
  handleThreadResolve,
  handleThreadsList,
  handleWhoami,
  settings,
} from "./messages";
import { handlePolls } from "./polls";
import { handleSpacePresetCreate, handleSpacePresetsList } from "./presets";
import { handleBotSharingRulesGet, handleSharingRuleDelete, handleSharingRulePut, handleSharingRulesList } from "./sharing-rules";
import {
  handlePublicSnapshotGet,
  handleSpaceSnapshotCreate,
  handleSpaceSnapshotRevoke,
  handleSpaceSnapshotsList,
  handleSpaceSnapshotSync,
} from "./snapshots";
import { handleSpace } from "./space";
import {
  handleBotSpacesList,
  handleSpaceCreate,
  handleSpaceDelete,
  handleSpaceMemberDelete,
  handleSpaceMemberPut,
  handleSpaceMembersList,
  handleSpacePatch,
  handleSpacesList,
} from "./spaces";
import { spaceIdSchema } from "./schemas";
import { InvalidInputError, NotFoundError, VersionConflictError, type Actor } from "./store";
import { errorResponse, htmlResponse, jsResponse, json, methodNotAllowed, UUID_RE } from "./util";
import { APP_JS, INDEX_HTML, UI_CSP } from "./ui";

function safeDecode(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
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

/** Shared-space routes served to both bots (/api/bot) and signed-in humans (/api). Each returns null when the path is not its own. */
const RESOURCE_HANDLERS = [handlePolls, handleMeals, handleCoordination, handleCalendar, handleBatch, handleSpace];

/** Pushes scheduled messages that are due. Failures are logged; the next cron run or inbox poll continues. */
function dispatchInBackground(env: Env, ctx: ExecutionContext): void {
  ctx.waitUntil(
    dispatchDue(env).catch((e: unknown) => {
      console.error(JSON.stringify({ message: "scheduled delivery failed", error: e instanceof Error ? e.name : "unknown" }));
    }),
  );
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

async function routeBot(request: Request, env: Env, url: URL, ctx: ExecutionContext): Promise<Response> {
  const path = url.pathname.replace(/\/+$/, "");
  const method = request.method.toUpperCase();

  if (path === "/api/bot/health") {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET, HEAD");
    return healthResponse(env);
  }
  if (path === "/api/bot/pair") {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET, HEAD");
    return htmlResponse(PAIR_HTML, UI_CSP);
  }
  if (path === "/api/bot/pair.js") {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET, HEAD");
    return jsResponse(PAIR_JS, UI_CSP);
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
  if (path === "/api/bot/messages/scheduled") {
    if (method !== "GET") return methodNotAllowed("GET");
    return handleScheduledList(env, member);
  }
  let m = /^\/api\/bot\/messages\/([^/]+)$/.exec(path);
  if (m && m[1]) {
    if (method === "DELETE") return handleScheduledCancel(env, member, m[1]);
    if (method !== "GET") return methodNotAllowed("GET, DELETE");
    return handleSentStatus(env, member, m[1]);
  }
  if (path === "/api/bot/inbox") {
    if (method !== "GET") return methodNotAllowed("GET");
    dispatchInBackground(env, ctx);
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

  if (path === "/api/bot/spaces") {
    if (method !== "GET") return methodNotAllowed("GET");
    return handleBotSpacesList(env, member);
  }
  if (/^\/api\/bot\/spaces\/[^/]+\/snapshots(\/.*)?$/.test(path)) {
    return errorResponse(403, "forbidden", "snapshot links can only be managed by a human owner in the web UI");
  }
  if (path === "/api/bot/sharing-rules") {
    if (method !== "GET") return methodNotAllowed("GET");
    return handleBotSharingRulesGet(url, env, member);
  }

  const botActor: Actor = { id: member.id, kind: "bot", name: member.display_name };
  for (const handle of RESOURCE_HANDLERS) {
    const res = await handle(request, env, botActor, "/api/bot", url, member.scopes, member);
    if (res) return res;
  }
  return errorResponse(404, "not_found", "not found");
}

async function routeUi(request: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method.toUpperCase();

  const auth = await authenticateUiUser(request, env);
  if (!auth.ok) return errorResponse(auth.status, auth.code, auth.message);

  if (path === "/" || path === "/index.html") {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET, HEAD");
    return htmlResponse(INDEX_HTML, UI_CSP);
  }
  if (path === "/app.js") {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET, HEAD");
    return jsResponse(APP_JS, UI_CSP);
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
  const mm = /^\/api\/members\/([^/]+)\/(pair|revoke)$/.exec(path);
  if (mm && mm[1] && mm[2]) {
    if (method !== "POST") return methodNotAllowed("POST");
    const decoded = safeDecode(mm[1]);
    if (decoded === null) return errorResponse(400, "invalid_request", "invalid member id encoding");
    const mid = parseMemberId(decoded);
    if (!mid) return errorResponse(404, "not_found", "not found");
    const actor: Actor = { id: auth.email, kind: "human" };
    return mm[2] === "pair" ? handleMemberPairCreate(env, url, actor, mid) : handleMemberRevoke(env, actor, mid);
  }

  // Legacy 2-peer aliases
  if (path === "/api/peers") {
    if (method !== "GET") return methodNotAllowed("GET");
    return handlePeersList(env);
  }
  const pm = /^\/api\/peers\/(peer_a|peer_b)\/(pair|revoke)$/.exec(path);
  if (pm && pm[1] && pm[2]) {
    if (method !== "POST") return methodNotAllowed("POST");
    const p = parsePeerId(pm[1]);
    if (!p) return errorResponse(404, "not_found", "not found");
    const actor: Actor = { id: auth.email, kind: "human" };
    return pm[2] === "pair" ? handleMemberPairCreate(env, url, actor, p) : handleMemberRevoke(env, actor, p);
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
  const td = /^\/api\/threads\/([^/]+)$/.exec(path);
  if (td && td[1]) {
    if (method !== "GET") return methodNotAllowed("GET");
    const tid = safeDecode(td[1]);
    if (tid === null) return errorResponse(400, "invalid_request", "invalid thread id encoding");
    return handleThreadGet(env, tid);
  }

  // Human Approvals inbox
  if (path === "/api/approvals") {
    if (method !== "GET") return methodNotAllowed("GET");
    return handleApprovalsList(url, env);
  }
  const am = /^\/api\/approvals\/([^/]+)\/([^/]+)$/.exec(path);
  if (am && am[1] && am[2]) {
    if (method !== "POST") return methodNotAllowed("POST");
    const aid = safeDecode(am[2]);
    if (aid === null) return errorResponse(400, "invalid_request", "invalid approval id encoding");
    return handleApprovalDecision(request, env, { id: auth.email, kind: "human" }, am[1], aid);
  }

  // Scoped Spaces management (Human Access UI)
  if (path === "/api/spaces") {
    if (method === "GET") return handleSpacesList(env);
    if (method === "POST") return handleSpaceCreate(request, env, { id: auth.email, kind: "human" });
    return methodNotAllowed("GET, POST");
  }
  if (path === "/api/space-presets") {
    if (method !== "GET") return methodNotAllowed("GET");
    return handleSpacePresetsList(env);
  }
  const spp = /^\/api\/space-presets\/([a-z-]+)$/.exec(path);
  if (spp && spp[1]) {
    if (method !== "POST") return methodNotAllowed("POST");
    return handleSpacePresetCreate(request, env, { id: auth.email, kind: "human" }, spp[1]);
  }
  const spm = /^\/api\/spaces\/([^/]+)\/members\/([^/]+)$/.exec(path);
  if (spm && spm[1] && spm[2]) {
    const sid = safeDecode(spm[1]);
    const mid = safeDecode(spm[2]);
    if (sid === null || mid === null) return errorResponse(400, "invalid_request", "invalid id encoding");
    if (!spaceIdSchema.safeParse(sid).success) return errorResponse(404, "not_found", "not found");
    const parsedMid = parseMemberId(mid);
    if (!parsedMid) return errorResponse(404, "not_found", "not found");
    const actor: Actor = { id: auth.email, kind: "human" };
    if (method === "PUT") return handleSpaceMemberPut(request, env, actor, sid, parsedMid);
    if (method === "DELETE") return handleSpaceMemberDelete(env, actor, sid, parsedMid);
    return methodNotAllowed("PUT, DELETE");
  }
  const spl = /^\/api\/spaces\/([^/]+)\/members$/.exec(path);
  if (spl && spl[1]) {
    if (method !== "GET") return methodNotAllowed("GET");
    const sid = safeDecode(spl[1]);
    if (sid === null) return errorResponse(400, "invalid_request", "invalid space id encoding");
    if (!spaceIdSchema.safeParse(sid).success) return errorResponse(404, "not_found", "not found");
    return handleSpaceMembersList(env, sid);
  }
  const spd = /^\/api\/spaces\/([^/]+)$/.exec(path);
  if (spd && spd[1]) {
    const sid = safeDecode(spd[1]);
    if (sid === null) return errorResponse(400, "invalid_request", "invalid space id encoding");
    if (!spaceIdSchema.safeParse(sid).success) return errorResponse(404, "not_found", "not found");
    const actor: Actor = { id: auth.email, kind: "human" };
    if (method === "PATCH") return handleSpacePatch(request, env, actor, sid);
    if (method === "DELETE") return handleSpaceDelete(url, env, actor, sid);
    return methodNotAllowed("PATCH, DELETE");
  }

  // Per-member sharing rules (Human Access UI)
  if (path === "/api/sharing-rules") {
    if (method !== "GET") return methodNotAllowed("GET");
    return handleSharingRulesList(env);
  }
  const srm = /^\/api\/sharing-rules\/([^/]+)$/.exec(path);
  if (srm && srm[1]) {
    const decoded = safeDecode(srm[1]);
    if (decoded === null) return errorResponse(400, "invalid_request", "invalid member id encoding");
    const mid = parseMemberId(decoded);
    if (!mid) return errorResponse(404, "not_found", "not found");
    const actor: Actor = { id: auth.email, kind: "human" };
    if (method === "PUT") return handleSharingRulePut(request, env, actor, mid);
    if (method === "DELETE") return handleSharingRuleDelete(env, actor, mid);
    return methodNotAllowed("PUT, DELETE");
  }

  // Space read-only snapshot share links (Human-only Access UI)
  const spsSync = /^\/api\/spaces\/([^/]+)\/snapshots\/([^/]+)\/sync$/.exec(path);
  if (spsSync && spsSync[1] && spsSync[2]) {
    if (method !== "POST") return methodNotAllowed("POST");
    const sid = safeDecode(spsSync[1]);
    if (sid === null) return errorResponse(400, "invalid_request", "invalid space id encoding");
    if (!spaceIdSchema.safeParse(sid).success || !UUID_RE.test(spsSync[2])) return errorResponse(404, "not_found", "not found");
    return handleSpaceSnapshotSync(env, { id: auth.email, kind: "human" }, sid, spsSync[2]);
  }
  const spsDel = /^\/api\/spaces\/([^/]+)\/snapshots\/([^/]+)$/.exec(path);
  if (spsDel && spsDel[1] && spsDel[2]) {
    if (method !== "DELETE") return methodNotAllowed("DELETE");
    const sid = safeDecode(spsDel[1]);
    if (sid === null) return errorResponse(400, "invalid_request", "invalid space id encoding");
    if (!spaceIdSchema.safeParse(sid).success || !UUID_RE.test(spsDel[2])) return errorResponse(404, "not_found", "not found");
    return handleSpaceSnapshotRevoke(env, { id: auth.email, kind: "human" }, sid, spsDel[2]);
  }
  const spsCol = /^\/api\/spaces\/([^/]+)\/snapshots$/.exec(path);
  if (spsCol && spsCol[1]) {
    const sid = safeDecode(spsCol[1]);
    if (sid === null) return errorResponse(400, "invalid_request", "invalid space id encoding");
    if (!spaceIdSchema.safeParse(sid).success) return errorResponse(404, "not_found", "not found");
    if (method === "GET") return handleSpaceSnapshotsList(env, sid);
    if (method === "POST") return handleSpaceSnapshotCreate(request, env, url, { id: auth.email, kind: "human" }, sid);
    return methodNotAllowed("GET, POST");
  }

  const humanActor: Actor = { id: auth.email, kind: "human" };
  for (const handle of RESOURCE_HANDLERS) {
    const res = await handle(request, env, humanActor, "/api", url);
    if (res) return res;
  }
  return errorResponse(404, "not_found", "not found");
}

/** Optional frequent trigger that delivers scheduled messages on time. See wrangler.toml.example. */
const DISPATCH_CRON = "*/5 * * * *";

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (path === "/api/health" || path === "/health") {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET, HEAD");
    return healthResponse(env);
  }
  // Read-only frozen snapshot share links (protected by Cloudflare Access unless the owner adds a /s/* Bypass policy).
  const snapMatch = /^\/s\/([^/]+)\/?$/.exec(path);
  if (snapMatch && snapMatch[1]) {
    return handlePublicSnapshotGet(request, env, snapMatch[1]);
  }
  // Everything under /api/bot/ is the token-authenticated bot API (Cloudflare Access bypass path).
  if (path === "/api/bot" || path.startsWith("/api/bot/")) return routeBot(request, env, url, ctx);
  return routeUi(request, env, url);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await route(request, env, ctx);
    } catch (e) {
      if (e instanceof NotFoundError) return errorResponse(404, "not_found", e.message);
      if (e instanceof InvalidInputError) return errorResponse(400, "invalid_request", e.message);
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
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    dispatchInBackground(env, ctx);
    // The frequent trigger only delivers scheduled messages; cleanup stays on the hourly one.
    if (controller.cron === DISPATCH_CRON) return;
    ctx.waitUntil(
      cleanup(env).catch((e: unknown) => {
        console.error(JSON.stringify({ message: "cleanup failed", error: e instanceof Error ? e.name : "unknown" }));
      }),
    );
  },
} satisfies ExportedHandler<Env>;

export { cleanup };
