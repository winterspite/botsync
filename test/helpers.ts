import { env, exports } from "cloudflare:workers";
import { accessJwks, mintAccessJwt } from "./fixtures";

export const BASE = "https://botsync.example.test";

export interface CallOpts {
  token?: string | null;
  body?: unknown;
  raw?: string;
  contentType?: string | null;
  headers?: Record<string, string>;
}

export async function call(method: string, path: string, opts: CallOpts = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers["Authorization"] = "Bearer " + opts.token;
  let body: string | undefined;
  if (opts.raw !== undefined) body = opts.raw;
  else if (opts.body !== undefined) body = JSON.stringify(opts.body);
  if (body !== undefined && opts.contentType !== null) headers["Content-Type"] = opts.contentType ?? "application/json";
  return exports.default.fetch(BASE + path, { method, headers, body });
}

/** Calls the UI/API as a signed-in Access user. */
export async function ui(method: string, path: string, body?: unknown, claims: Record<string, unknown> = {}): Promise<Response> {
  const jwt = await mintAccessJwt(claims);
  return call(method, path, { body, headers: { "Cf-Access-Jwt-Assertion": jwt } });
}

export const nowSec = () => Math.floor(Date.now() / 1000);

let counter = 0;
export function msg(type: string, payload: unknown, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  counter += 1;
  return { type, payload, idempotency_key: "k-" + counter + "-" + crypto.randomUUID(), timestamp: nowSec(), ...overrides };
}

export async function resetDb(): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM item_comments"),
    env.DB.prepare("DELETE FROM meal_plans"),
    env.DB.prepare("DELETE FROM meal_requests"),
    env.DB.prepare("DELETE FROM meal_favourites"),
    env.DB.prepare("DELETE FROM availability_blocks"),
    env.DB.prepare("DELETE FROM household_requests"),
    env.DB.prepare("DELETE FROM owner_decisions"),
    env.DB.prepare("DELETE FROM messages"),
    env.DB.prepare("DELETE FROM threads"),
    env.DB.prepare("DELETE FROM list_items"),
    env.DB.prepare("DELETE FROM lists"),
    env.DB.prepare("DELETE FROM planners"),
    env.DB.prepare("DELETE FROM tracker_entries"),
    env.DB.prepare("DELETE FROM trackers"),
    env.DB.prepare("DELETE FROM bot_activity"),
    env.DB.prepare("DELETE FROM rate_limits"),
    env.DB.prepare("DELETE FROM pairing_codes"),
    env.DB.prepare("DELETE FROM peer_credentials"),
    env.DB.prepare("DELETE FROM members"),
    env.DB.prepare("DELETE FROM message_deliveries"),
    env.DB.prepare("DELETE FROM sharing_rules"),
    env.DB.prepare("DELETE FROM poll_votes"),
    env.DB.prepare("DELETE FROM poll_options"),
    env.DB.prepare("DELETE FROM polls"),
    env.DB.prepare("DELETE FROM space_snapshots"),
    env.DB.prepare("DELETE FROM space_members"),
    env.DB.prepare("DELETE FROM spaces WHERE id != 'household'"),
    env.DB.prepare(
      "INSERT OR IGNORE INTO spaces (id, name, description, icon, is_default, created_at, updated_at) VALUES ('household', 'Household', 'Default shared space', '🏠', 1, 1, 1)",
    ),
  ]);
}

export interface Captured {
  url: string;
  method: string;
  headers: Headers;
  body: string;
  redirect: RequestInit["redirect"];
}

type Handler = (req: Captured) => Response | Promise<Response>;

/**
 * Replaces global fetch. Requests to the Access certs endpoint are served the test JWKS;
 * everything else (webhook pushes) goes to the handler.
 */
export function mockFetch(handler: Handler = () => new Response(null, { status: 200 })) {
  const original = globalThis.fetch;
  const calls: Captured[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input as RequestInfo, init);
    if (new URL(req.url).pathname === "/cdn-cgi/access/certs") {
      return Response.json(await accessJwks());
    }
    const c: Captured = { url: req.url, method: req.method, headers: req.headers, body: await req.text(), redirect: init?.redirect };
    calls.push(c);
    return handler(c);
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}
