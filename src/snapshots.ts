// Hardened read-only snapshot share links.
// Security invariants:
// - Human-only management (Cloudflare Access + CSRF). Bots can never create, list, sync, or revoke snapshots.
// - Plaintext 256-bit random token is returned ONCE on create; ONLY its SHA-256 hex hash is stored in D1.
// - Public route GET /s/:token reads ONLY the frozen, sanitized snapshot_json (never live tables),
//   returns uniform 404 for invalid/expired/revoked tokens, enforces IP rate limiting,
//   strictly HTML-escapes every field, and serves zero-JS CSP (default-src 'none').
import { snapshotCreateBody } from "./schemas";
import { readJsonBody } from "./space";
import { requireSpaceRow, type SpaceRow } from "./spaces";
import { audit, type Actor } from "./store";
import { errorResponse, iso, json, methodNotAllowed, sha256Hex } from "./util";

const SNAPSHOT_IP_LIMIT_PER_MIN = 30;
const SNAPSHOT_GLOBAL_LIMIT_PER_MIN = 120;
const SNAPSHOT_TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;

export const SNAPSHOT_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const SNAPSHOT_HEADERS: Record<string, string> = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": SNAPSHOT_CSP,
  "X-Robots-Tag": "noindex, nofollow, noarchive",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

interface SnapshotRow {
  id: string;
  space_id: string;
  label: string;
  token_hash: string;
  include_lists: number;
  include_planners: number;
  include_trackers: number;
  snapshot_json: string;
  created_by: string;
  created_at: number;
  synced_at: number;
  expires_at: number | null;
  revoked_at: number | null;
}

interface SnapshotListItem {
  title: string;
  done: boolean;
  category: string | null;
  notes: string | null;
  quantity: string | null;
  due_date: string | null;
  url: string | null;
}

interface SnapshotList {
  name: string;
  items: SnapshotListItem[];
}

interface SnapshotPlanner {
  title: string;
  starts_at: string | null;
  ends_at: string | null;
  location: string | null;
  status: string;
}

interface SnapshotTracker {
  name: string;
  unit: string | null;
  target: number | null;
  entries: { value: number; recorded_at: string | null }[];
}

interface SnapshotPayload {
  schema_version: 1;
  label: string;
  space: {
    name: string;
    description: string | null;
    icon: string | null;
  };
  synced_at: string;
  lists?: SnapshotList[];
  planners?: SnapshotPlanner[];
  trackers?: SnapshotTracker[];
}

function generateSnapshotToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function safeHttpHref(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (!u.hostname) return null;
    return u.toString();
  } catch {
    return null;
  }
}

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function snapshotStatus(row: SnapshotRow, now: number): "active" | "expired" | "revoked" {
  if (row.revoked_at !== null) return "revoked";
  if (row.expires_at !== null && row.expires_at <= now) return "expired";
  return "active";
}

function snapshotMetaOut(row: SnapshotRow, now: number) {
  return {
    id: row.id,
    space_id: row.space_id,
    label: row.label,
    include_lists: row.include_lists === 1,
    include_planners: row.include_planners === 1,
    include_trackers: row.include_trackers === 1,
    status: snapshotStatus(row, now),
    created_by: row.created_by,
    created_at: iso(row.created_at),
    synced_at: iso(row.synced_at),
    expires_at: iso(row.expires_at),
    revoked_at: iso(row.revoked_at),
  };
}

/**
 * Captures a strictly sanitized, isolated snapshot of a single space's opted-in data.
 * Never includes emails, assignees, comments, member IDs, bot metadata, threads, audit logs, or other spaces.
 */
async function buildSnapshotPayload(
  db: D1Database,
  space: SpaceRow,
  label: string,
  opts: { include_lists: boolean; include_planners: boolean; include_trackers: boolean },
  syncedAtMs: number,
): Promise<SnapshotPayload> {
  const payload: SnapshotPayload = {
    schema_version: 1,
    label,
    space: {
      name: space.name,
      description: space.description,
      icon: space.icon,
    },
    synced_at: new Date(syncedAtMs).toISOString(),
  };

  if (opts.include_lists) {
    const listRows = await db
      .prepare("SELECT id, name FROM lists WHERE space_id = ?1 AND archived = 0 ORDER BY created_at ASC LIMIT 200")
      .bind(space.id)
      .all<{ id: string; name: string }>();

    const lists: SnapshotList[] = [];
    for (const l of listRows.results ?? []) {
      const itemRows = await db
        .prepare(
          "SELECT text, checked, category, notes, quantity, due_date, url FROM list_items WHERE list_id = ?1 ORDER BY position ASC, created_at ASC LIMIT 1000",
        )
        .bind(l.id)
        .all<{
          text: string;
          checked: number;
          category: string | null;
          notes: string | null;
          quantity: string | null;
          due_date: string | null;
          url: string | null;
        }>();
      lists.push({
        name: l.name,
        items: (itemRows.results ?? []).map((it) => ({
          title: it.text,
          done: it.checked === 1,
          category: it.category ?? null,
          notes: it.notes ?? null,
          quantity: it.quantity ?? null,
          due_date: it.due_date ?? null,
          url: safeHttpHref(it.url),
        })),
      });
    }
    payload.lists = lists;
  }

  if (opts.include_planners) {
    const plannerRows = await db
      .prepare(
        "SELECT title, starts_at, ends_at, location, status FROM planners WHERE space_id = ?1 ORDER BY (starts_at IS NULL) ASC, starts_at ASC, created_at ASC LIMIT 500",
      )
      .bind(space.id)
      .all<{
        title: string;
        starts_at: string | null;
        ends_at: string | null;
        location: string | null;
        status: string;
      }>();
    payload.planners = (plannerRows.results ?? []).map((p) => ({
      title: p.title,
      starts_at: p.starts_at,
      ends_at: p.ends_at,
      location: p.location,
      status: p.status,
    }));
  }

  if (opts.include_trackers) {
    const trackerRows = await db
      .prepare("SELECT id, name, unit, target FROM trackers WHERE space_id = ?1 ORDER BY created_at ASC LIMIT 200")
      .bind(space.id)
      .all<{ id: string; name: string; unit: string | null; target: number | null }>();

    const trackers: SnapshotTracker[] = [];
    for (const t of trackerRows.results ?? []) {
      const entryRows = await db
        .prepare("SELECT value, recorded_at FROM tracker_entries WHERE tracker_id = ?1 ORDER BY recorded_at DESC LIMIT 50")
        .bind(t.id)
        .all<{ value: number; recorded_at: number }>();
      trackers.push({
        name: t.name,
        unit: t.unit,
        target: t.target,
        entries: (entryRows.results ?? []).map((e) => ({
          value: e.value,
          recorded_at: iso(e.recorded_at),
        })),
      });
    }
    payload.trackers = trackers;
  }

  return payload;
}

// ---- Human-only management handlers (Access + CSRF) -------------------------

export async function handleSpaceSnapshotsList(env: Env, spaceId: string): Promise<Response> {
  await requireSpaceRow(env.DB, spaceId);
  const now = Date.now();
  const rows = await env.DB.prepare(
    "SELECT id, space_id, label, include_lists, include_planners, include_trackers, created_by, created_at, synced_at, expires_at, revoked_at " +
      "FROM space_snapshots WHERE space_id = ?1 ORDER BY created_at DESC LIMIT 100",
  )
    .bind(spaceId)
    .all<SnapshotRow>();
  return json(200, {
    snapshots: (rows.results ?? []).map((r) => snapshotMetaOut(r, now)),
  });
}

export async function handleSpaceSnapshotCreate(
  request: Request,
  env: Env,
  url: URL,
  actor: Actor,
  spaceId: string,
): Promise<Response> {
  const space = await requireSpaceRow(env.DB, spaceId);
  const parsed = await readJsonBody(request, snapshotCreateBody);
  if (!parsed.ok) return parsed.response;

  const { label, include_lists, include_planners, include_trackers, expires_in_days } = parsed.value;
  const now = Date.now();
  const expiresAt = expires_in_days ? now + expires_in_days * 86_400_000 : null;
  const id = crypto.randomUUID();
  const token = generateSnapshotToken();
  const tokenHash = await sha256Hex(token);

  const payload = await buildSnapshotPayload(
    env.DB,
    space,
    label,
    { include_lists, include_planners, include_trackers },
    now,
  );

  await env.DB.prepare(
    "INSERT INTO space_snapshots (id, space_id, label, token_hash, include_lists, include_planners, include_trackers, snapshot_json, created_by, created_at, synced_at, expires_at, revoked_at) " +
      "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10, ?11, NULL)",
  )
    .bind(
      id,
      space.id,
      label,
      tokenHash,
      include_lists ? 1 : 0,
      include_planners ? 1 : 0,
      include_trackers ? 1 : 0,
      JSON.stringify(payload),
      actor.id,
      now,
      expiresAt,
    )
    .run();

  await audit(env.DB, actor, "snapshot.create", "snapshot", id, 'Created snapshot "' + label + '" for ' + space.name, {
    space_id: space.id,
    include_lists,
    include_planners,
    include_trackers,
    expires_at: iso(expiresAt),
  });

  const row = await env.DB.prepare("SELECT * FROM space_snapshots WHERE id = ?1").bind(id).first<SnapshotRow>();
  if (!row) return errorResponse(500, "internal_error", "failed to load created snapshot");

  return json(201, {
    snapshot: snapshotMetaOut(row, now),
    token,
    url: new URL("/s/" + token, url.origin).toString(),
    warning: "This share link is shown only once and cannot be recovered later. Anyone with the link can view this frozen snapshot.",
  });
}

export async function handleSpaceSnapshotSync(
  env: Env,
  actor: Actor,
  spaceId: string,
  snapId: string,
): Promise<Response> {
  const space = await requireSpaceRow(env.DB, spaceId);
  const row = await env.DB.prepare("SELECT * FROM space_snapshots WHERE id = ?1 AND space_id = ?2")
    .bind(snapId, spaceId)
    .first<SnapshotRow>();
  if (!row) return errorResponse(404, "not_found", "snapshot not found");
  if (row.revoked_at !== null) return errorResponse(409, "snapshot_revoked", "revoked snapshots cannot be synced");

  const now = Date.now();
  const payload = await buildSnapshotPayload(
    env.DB,
    space,
    row.label,
    {
      include_lists: row.include_lists === 1,
      include_planners: row.include_planners === 1,
      include_trackers: row.include_trackers === 1,
    },
    now,
  );

  await env.DB.prepare("UPDATE space_snapshots SET snapshot_json = ?2, synced_at = ?3 WHERE id = ?1")
    .bind(snapId, JSON.stringify(payload), now)
    .run();

  await audit(env.DB, actor, "snapshot.sync", "snapshot", snapId, 'Synced snapshot "' + row.label + '"', {
    space_id: spaceId,
  });

  const updated = await env.DB.prepare("SELECT * FROM space_snapshots WHERE id = ?1").bind(snapId).first<SnapshotRow>();
  if (!updated) return errorResponse(404, "not_found", "snapshot not found");
  return json(200, { snapshot: snapshotMetaOut(updated, now) });
}

export async function handleSpaceSnapshotRevoke(
  env: Env,
  actor: Actor,
  spaceId: string,
  snapId: string,
): Promise<Response> {
  await requireSpaceRow(env.DB, spaceId);
  const row = await env.DB.prepare("SELECT * FROM space_snapshots WHERE id = ?1 AND space_id = ?2")
    .bind(snapId, spaceId)
    .first<SnapshotRow>();
  if (!row) return errorResponse(404, "not_found", "snapshot not found");

  const now = Date.now();
  if (row.revoked_at === null) {
    await env.DB.prepare("UPDATE space_snapshots SET revoked_at = ?2, snapshot_json = '{}' WHERE id = ?1")
      .bind(snapId, now)
      .run();
    await audit(env.DB, actor, "snapshot.revoke", "snapshot", snapId, 'Revoked snapshot "' + row.label + '"', {
      space_id: spaceId,
    });
  }

  return json(200, { revoked: true, id: snapId, space_id: spaceId });
}

// ---- Public read-only snapshot route: GET /s/:token -------------------------

async function checkSnapshotRateLimit(db: D1Database, actor: string, limit: number): Promise<number | null> {
  const windowMs = 60_000;
  const now = Date.now();
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const row = await db
    .prepare(
      "INSERT INTO rate_limits (actor, window_start, count) VALUES (?1, ?2, 1) " +
        "ON CONFLICT(actor, window_start) DO UPDATE SET count = count + 1 RETURNING count",
    )
    .bind(actor, windowStart)
    .first<{ count: number }>();
  if ((row?.count ?? 1) > limit) {
    return Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000));
  }
  return null;
}

function clientIp(request: Request): string {
  const cf = request.headers.get("CF-Connecting-IP");
  if (cf && cf.trim()) return cf.trim().slice(0, 64);
  const xff = request.headers.get("X-Forwarded-For");
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first) return first.slice(0, 64);
  }
  return "unknown";
}

function snapshotNotFoundResponse(): Response {
  const html =
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="robots" content="noindex,nofollow,noarchive">' +
    "<title>Snapshot not found</title>" +
    "<style>body{margin:0;padding:48px 16px;font:15px/1.5 system-ui,-apple-system,sans-serif;background:#f6f7f9;color:#1b1f24;text-align:center}" +
    ".box{max-width:420px;margin:0 auto;background:#fff;border:1px solid #e4e7ec;border-radius:12px;padding:24px}</style>" +
    '</head><body><div class="box"><h1>Snapshot not found</h1>' +
    "<p>This read-only snapshot link is invalid, expired, or has been revoked.</p></div></body></html>";
  return new Response(html, { status: 404, headers: SNAPSHOT_HEADERS });
}

function renderSnapshotHtml(payload: SnapshotPayload): string {
  const icon = payload.space.icon ? escapeHtml(payload.space.icon) + " " : "";
  const title = escapeHtml(payload.space.name);
  const label = escapeHtml(payload.label);
  const desc = payload.space.description ? '<p class="desc">' + escapeHtml(payload.space.description) + "</p>" : "";
  const synced = escapeHtml(payload.synced_at);

  const sections: string[] = [];

  if (payload.lists && payload.lists.length > 0) {
    const listCards = payload.lists
      .map((l) => {
        const itemsHtml =
          l.items.length === 0
            ? '<p class="empty">No items.</p>'
            : '<ul class="items">' +
              l.items
                .map((it) => {
                  const meta: string[] = [];
                  if (it.category) meta.push('<span class="pill">' + escapeHtml(it.category) + "</span>");
                  if (it.quantity) meta.push('<span class="pill">Qty: ' + escapeHtml(it.quantity) + "</span>");
                  if (it.due_date) meta.push('<span class="pill">Due: ' + escapeHtml(it.due_date) + "</span>");
                  const href = safeHttpHref(it.url);
                  if (href) {
                    meta.push(
                      '<a class="link" href="' +
                        escapeHtml(href) +
                        '" rel="noopener noreferrer nofollow">Link</a>',
                    );
                  }
                  const notesHtml = it.notes ? '<div class="notes">' + escapeHtml(it.notes) + "</div>" : "";
                  const metaHtml = meta.length > 0 ? '<div class="meta">' + meta.join(" ") + "</div>" : "";
                  return (
                    '<li class="' +
                    (it.done ? "done" : "") +
                    '"><span class="chk">' +
                    (it.done ? "☑" : "☐") +
                    '</span><div class="it-body"><span class="it-title">' +
                    escapeHtml(it.title) +
                    "</span>" +
                    metaHtml +
                    notesHtml +
                    "</div></li>"
                  );
                })
                .join("") +
              "</ul>";
        return '<article class="card"><h3>' + escapeHtml(l.name) + "</h3>" + itemsHtml + "</article>";
      })
      .join("");
    sections.push("<section><h2>Lists</h2>" + listCards + "</section>");
  }

  if (payload.planners && payload.planners.length > 0) {
    const planCards = payload.planners
      .map((p) => {
        const meta: string[] = ['<span class="pill">' + escapeHtml(p.status) + "</span>"];
        if (p.starts_at) {
          const range = p.ends_at ? escapeHtml(p.starts_at) + " → " + escapeHtml(p.ends_at) : escapeHtml(p.starts_at);
          meta.push('<span class="pill">' + range + "</span>");
        }
        if (p.location) meta.push('<span class="pill">' + escapeHtml(p.location) + "</span>");
        return (
          '<article class="card"><h3>' +
          escapeHtml(p.title) +
          '</h3><div class="meta">' +
          meta.join(" ") +
          "</div></article>"
        );
      })
      .join("");
    sections.push("<section><h2>Plans</h2>" + planCards + "</section>");
  }

  if (payload.trackers && payload.trackers.length > 0) {
    const trackerCards = payload.trackers
      .map((t) => {
        const unit = t.unit ? " " + escapeHtml(t.unit) : "";
        const target = t.target !== null ? " · Target: " + escapeHtml(String(t.target)) + unit : "";
        const entries =
          t.entries.length === 0
            ? '<p class="empty">No entries.</p>'
            : '<ul class="entries">' +
              t.entries
                .map(
                  (e) =>
                    "<li><strong>" +
                    escapeHtml(String(e.value)) +
                    unit +
                    "</strong>" +
                    (e.recorded_at ? ' <span class="muted">(' + escapeHtml(e.recorded_at) + ")</span>" : "") +
                    "</li>",
                )
                .join("") +
              "</ul>";
        return (
          '<article class="card"><h3>' +
          escapeHtml(t.name) +
          '<span class="muted">' +
          target +
          "</span></h3>" +
          entries +
          "</article>"
        );
      })
      .join("");
    sections.push("<section><h2>Trackers</h2>" + trackerCards + "</section>");
  }

  const bodyContent =
    sections.length > 0 ? sections.join("") : '<p class="empty">This snapshot has no items yet.</p>';

  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="robots" content="noindex,nofollow,noarchive">' +
    '<meta name="color-scheme" content="light dark">' +
    "<title>" +
    title +
    " — " +
    label +
    " (Read-only Snapshot)</title>" +
    "<style>" +
    ":root{--bg:#f6f7f9;--card:#fff;--fg:#1b1f24;--muted:#667085;--line:#e4e7ec;--accent:#3b6cf6}" +
    "@media(prefers-color-scheme:dark){:root{--bg:#0f1115;--card:#181b21;--fg:#e7e9ee;--muted:#98a2b3;--line:#2a2f3a;--accent:#6f92ff}}" +
    "*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--fg)}" +
    ".wrap{max-width:760px;margin:0 auto;padding:20px 14px 48px}" +
    "header{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px 18px;margin-bottom:18px}" +
    ".badge{display:inline-block;font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.04em;padding:2px 8px;border-radius:99px;background:var(--bg);border:1px solid var(--line);color:var(--muted)}" +
    "h1{font-size:20px;margin:8px 0 4px}h2{font-size:15px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);margin:20px 0 8px}h3{font-size:16px;margin:0 0 8px}" +
    ".desc,.muted{color:var(--muted);font-size:13px}.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 16px;margin-bottom:12px}" +
    "ul.items,ul.entries{list-style:none;margin:0;padding:0}ul.items li{display:flex;gap:8px;padding:6px 0;border-top:1px solid var(--line)}ul.items li:first-child{border-top:0}" +
    "li.done .it-title{text-decoration:line-through;color:var(--muted)}.chk{flex:0 0 auto}.it-body{flex:1;min-width:0}" +
    ".meta{display:flex;flex-wrap:wrap;gap:6px;margin-top:4px}.pill{font-size:12px;padding:1px 8px;border-radius:99px;background:var(--bg);border:1px solid var(--line);color:var(--muted)}" +
    ".notes{font-size:13px;color:var(--muted);margin-top:4px;white-space:pre-wrap}.link{font-size:12px;color:var(--accent);text-decoration:none}.link:hover{text-decoration:underline}" +
    ".empty{color:var(--muted);font-size:14px;margin:4px 0}footer{margin-top:24px;text-align:center;font-size:12px;color:var(--muted)}" +
    '</style></head><body><div class="wrap">' +
    '<header><span class="badge">Read-only frozen snapshot</span>' +
    "<h1>" +
    icon +
    title +
    '</h1><div class="muted">' +
    label +
    " · Synced " +
    synced +
    "</div>" +
    desc +
    "</header>" +
    bodyContent +
    "<footer>Static read-only snapshot. No live room access, no bots, no connected accounts.</footer>" +
    "</div></body></html>"
  );
}

export async function handlePublicSnapshotGet(request: Request, env: Env, rawToken: string): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET, HEAD");

  const ip = clientIp(request);
  const ipHash = (await sha256Hex("snap-ip:" + ip)).slice(0, 24);
  const [ipRetry, globalRetry] = await Promise.all([
    checkSnapshotRateLimit(env.DB, "snap:ip:" + ipHash, SNAPSHOT_IP_LIMIT_PER_MIN),
    checkSnapshotRateLimit(env.DB, "snap:global", SNAPSHOT_GLOBAL_LIMIT_PER_MIN),
  ]);
  const retry = ipRetry ?? globalRetry;
  if (retry !== null) {
    return new Response("Too many requests", {
      status: 429,
      headers: { ...SNAPSHOT_HEADERS, "Content-Type": "text/plain; charset=utf-8", "Retry-After": String(retry) },
    });
  }

  if (!SNAPSHOT_TOKEN_RE.test(rawToken)) {
    return snapshotNotFoundResponse();
  }

  const tokenHash = await sha256Hex(rawToken);
  const row = await env.DB.prepare(
    "SELECT snapshot_json, synced_at, expires_at, revoked_at FROM space_snapshots WHERE token_hash = ?1",
  )
    .bind(tokenHash)
    .first<Pick<SnapshotRow, "snapshot_json" | "synced_at" | "expires_at" | "revoked_at">>();

  const now = Date.now();
  if (!row || row.revoked_at !== null || (row.expires_at !== null && row.expires_at <= now)) {
    return snapshotNotFoundResponse();
  }

  let payload: SnapshotPayload;
  try {
    payload = JSON.parse(row.snapshot_json) as SnapshotPayload;
  } catch {
    return snapshotNotFoundResponse();
  }

  const html = renderSnapshotHtml(payload);
  return new Response(method === "HEAD" ? null : html, { status: 200, headers: SNAPSHOT_HEADERS });
}
