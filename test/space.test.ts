import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ALLOWED_EMAIL, PEER_A_TOKEN, PEER_B_TOKEN } from "./fixtures";
import { call, mockFetch, msg, resetDb, ui } from "./helpers";
import { mintAccessJwt } from "./fixtures";
import { validateWebhookUrl } from "../src/ssrf";

let restore: (() => void) | null = null;
beforeEach(async () => {
  await resetDb();
  restore = mockFetch(() => new Response(null, { status: 200 })).restore;
});
afterEach(() => {
  restore?.();
  restore = null;
});

describe("Cloudflare Access protection of the web UI", () => {
  it("rejects requests without an Access token, even with a spoofed email header", async () => {
    for (const p of ["/", "/app.js", "/api/lists", "/api/activity", "/api/me"]) {
      const res = await call("GET", p, { headers: { "Cf-Access-Authenticated-User-Email": ALLOWED_EMAIL } });
      expect(res.status, p).toBe(401);
    }
  });
  it("serves the UI with a valid Access JWT and strict security headers", async () => {
    const res = await ui("GET", "/");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    const csp = res.headers.get("Content-Security-Policy")!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    const html = await res.text();
    expect(html).not.toMatch(/<script(?![^>]*src=)/i);
    expect(html).toContain("Bot Activity");
    const js = await ui("GET", "/app.js");
    expect(js.status).toBe(200);
    const src = await js.text();
    expect(src).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML|document\.write/);
  });
  it("accepts the CF_Authorization cookie", async () => {
    const jwt = await mintAccessJwt();
    const res = await call("GET", "/api/me", { headers: { Cookie: "foo=1; CF_Authorization=" + jwt } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ email: ALLOWED_EMAIL });
  });
  it("rejects tampered, expired, wrong-audience, wrong-issuer, wrong-alg tokens", async () => {
    const bad = [
      await mintAccessJwt({}, { tamper: true }),
      await mintAccessJwt({ exp: Math.floor(Date.now() / 1000) - 3600 }),
      await mintAccessJwt({ aud: ["some-other-app"] }),
      await mintAccessJwt({ iss: "https://evil.cloudflareaccess.com" }),
      await mintAccessJwt({}, { alg: "none" }),
      await mintAccessJwt({}, { kid: "unknown" }),
      "not.a.jwt",
      "abc",
    ];
    for (const jwt of bad) {
      const res = await call("GET", "/api/lists", { headers: { "Cf-Access-Jwt-Assertion": jwt } });
      expect(res.status, jwt.slice(0, 20)).toBe(401);
    }
  });
  it("rejects a valid token for an email not in ALLOWED_EMAILS", async () => {
    const res = await ui("GET", "/api/lists", undefined, { email: "stranger@example.com" });
    expect(res.status).toBe(403);
  });
  it("rejects mismatched identity header", async () => {
    const jwt = await mintAccessJwt();
    const res = await call("GET", "/api/lists", { headers: { "Cf-Access-Jwt-Assertion": jwt, "Cf-Access-Authenticated-User-Email": "partner@example.com" } });
    expect(res.status).toBe(403);
  });
  it("allows the second allowed email, case-insensitively", async () => {
    const res = await ui("GET", "/api/lists", undefined, { email: "Partner@Example.com" });
    expect(res.status).toBe(200);
  });
  it("blocks cross-site writes", async () => {
    const jwt = await mintAccessJwt();
    const r1 = await call("POST", "/api/lists", { body: { name: "x" }, headers: { "Cf-Access-Jwt-Assertion": jwt, Origin: "https://evil.example" } });
    expect(r1.status).toBe(403);
    const r2 = await call("POST", "/api/lists", { body: { name: "x" }, headers: { "Cf-Access-Jwt-Assertion": jwt, "Sec-Fetch-Site": "cross-site" } });
    expect(r2.status).toBe(403);
    const ok = await call("POST", "/api/lists", { body: { name: "x" }, headers: { "Cf-Access-Jwt-Assertion": jwt, Origin: "https://botsync.example.test" } });
    expect(ok.status).toBe(201);
  });
  it("bot tokens do not grant UI access and Access JWTs do not grant bot API access", async () => {
    expect((await call("GET", "/api/lists", { token: PEER_A_TOKEN })).status).toBe(401);
    const jwt = await mintAccessJwt();
    expect((await call("GET", "/api/bot/inbox", { headers: { "Cf-Access-Jwt-Assertion": jwt } })).status).toBe(401);
  });
});

describe("shared lists", () => {
  it("UI and bots share lists with CRUD and audit entries", async () => {
    const created = await ui("POST", "/api/lists", { name: "Groceries" });
    expect(created.status).toBe(201);
    const list = (await created.json<{ list: { id: string; version: number } }>()).list;
    expect(list.version).toBe(1);

    const added = await call("POST", "/api/bot/lists/" + list.id + "/items", { token: PEER_A_TOKEN, body: { text: "Milk" } });
    expect(added.status).toBe(201);
    const withItem = (await added.json<{ list: { items: { id: string }[]; version: number } }>()).list;
    expect(withItem.items).toHaveLength(1);
    expect(withItem.version).toBe(2);

    const checked = await ui("PATCH", "/api/lists/" + list.id + "/items/" + withItem.items[0]!.id, { checked: true });
    expect((await checked.json<{ list: { items: { checked: boolean }[] } }>()).list.items[0]!.checked).toBe(true);

    const renamed = await call("PATCH", "/api/bot/lists/" + list.id, { token: PEER_B_TOKEN, body: { name: "Food" } });
    expect((await renamed.json<{ list: { name: string } }>()).list.name).toBe("Food");

    const all = await (await ui("GET", "/api/lists")).json<{ lists: { name: string; items: unknown[] }[] }>();
    expect(all.lists[0]!.name).toBe("Food");

    const act = await (await ui("GET", "/api/activity")).json<{ activity: { actor: string; action: string }[] }>();
    const actions = act.activity.map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(["list.create", "list.item.add", "list.item.check", "list.update"]));
    expect(act.activity.find((a) => a.action === "list.create")!.actor).toBe(ALLOWED_EMAIL);
    expect(act.activity.find((a) => a.action === "list.item.add")!.actor).toBe("peer_a");

    expect((await ui("DELETE", "/api/lists/" + list.id + "/items/" + withItem.items[0]!.id)).status).toBe(200);
    expect((await ui("DELETE", "/api/lists/" + list.id)).status).toBe(200);
    expect((await ui("GET", "/api/lists/" + list.id)).status).toBe(404);
  });

  it("optimistic concurrency: stale expected_version returns 409 with current version", async () => {
    const list = (await (await ui("POST", "/api/lists", { name: "A" })).json<{ list: { id: string } }>()).list;
    const ok = await ui("PATCH", "/api/lists/" + list.id, { name: "B", expected_version: 1 });
    expect(ok.status).toBe(200);
    const stale = await call("PATCH", "/api/bot/lists/" + list.id, { token: PEER_A_TOKEN, body: { name: "C", expected_version: 1 } });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: "version_conflict", details: { current_version: 2 } } });
    const staleItem = await ui("POST", "/api/lists/" + list.id + "/items", { text: "x", expected_version: 1 });
    expect(staleItem.status).toBe(409);
    const staleDelete = await ui("DELETE", "/api/lists/" + list.id + "?expected_version=1");
    expect(staleDelete.status).toBe(409);
    const good = await ui("PATCH", "/api/lists/" + list.id, { name: "D", expected_version: 2 });
    expect(good.status).toBe(200);
  });

  it("list_update messages apply to shared lists", async () => {
    const r = await call("POST", "/api/bot/messages", { token: PEER_A_TOKEN, body: msg("list_update", { action: "create_list", name: "Packing" }) });
    expect(r.status).toBe(201);
    const lid = (await r.json<{ applied: { entity_id: string } }>()).applied.entity_id;
    const add = await call("POST", "/api/bot/messages", { token: PEER_B_TOKEN, body: msg("list_update", { action: "add_item", list_id: lid, text: "Socks" }) });
    expect(add.status).toBe(201);
    const l = await (await ui("GET", "/api/lists/" + lid)).json<{ list: { items: { id: string; text: string }[] } }>();
    expect(l.list.items[0]!.text).toBe("Socks");
    const chk = await call("POST", "/api/bot/messages", {
      token: PEER_A_TOKEN,
      body: msg("list_update", { action: "check_item", list_id: lid, item_id: l.list.items[0]!.id }),
    });
    expect(chk.status).toBe(201);
    const missing = await call("POST", "/api/bot/messages", { token: PEER_A_TOKEN, body: msg("list_update", { action: "add_item", list_id: crypto.randomUUID(), text: "x" }) });
    expect(missing.status).toBe(404);
  });

  it("validates list writes strictly", async () => {
    expect((await ui("POST", "/api/lists", { name: "" })).status).toBe(400);
    expect((await ui("POST", "/api/lists", { name: "x", extra: 1 })).status).toBe(400);
    expect((await ui("POST", "/api/lists", { name: "a\nb" })).status).toBe(400);
    expect((await call("POST", "/api/lists", { raw: "<b>", contentType: "text/html", headers: { "Cf-Access-Jwt-Assertion": await mintAccessJwt() } })).status).toBe(415);
    expect((await ui("GET", "/api/lists/not-a-uuid")).status).toBe(404);
  });
});

describe("shared planners and trackers", () => {
  it("planner CRUD with versions", async () => {
    const c = await ui("POST", "/api/planners", { title: "Beach day", starts_at: "2026-12-26T10:00:00-05:00" });
    expect(c.status).toBe(201);
    const p = (await c.json<{ planner: { id: string; status: string; version: number } }>()).planner;
    expect(p.status).toBe("proposed");
    const u = await call("PATCH", "/api/bot/planners/" + p.id, { token: PEER_B_TOKEN, body: { status: "confirmed", notes: null, expected_version: 1 } });
    expect(u.status).toBe(200);
    expect((await u.json<{ planner: { status: string; version: number } }>()).planner).toMatchObject({ status: "confirmed", version: 2 });
    const stale = await ui("PATCH", "/api/planners/" + p.id, { title: "Other", expected_version: 1 });
    expect(stale.status).toBe(409);
    expect((await ui("PATCH", "/api/planners/" + p.id, { expected_version: 2 })).status).toBe(400);
    const list = await (await ui("GET", "/api/planners")).json<{ planners: unknown[] }>();
    expect(list.planners).toHaveLength(1);
    expect((await ui("DELETE", "/api/planners/" + p.id + "?expected_version=2")).status).toBe(200);
  });

  it("tracker CRUD, entries and tracker_update messages", async () => {
    const c = await call("POST", "/api/bot/trackers", { token: PEER_A_TOKEN, body: { name: "Water", unit: "glasses", target: 8 } });
    expect(c.status).toBe(201);
    const t = (await c.json<{ tracker: { id: string } }>()).tracker;
    const e = await ui("POST", "/api/trackers/" + t.id + "/entries", { value: 2, note: "morning" });
    expect(e.status).toBe(201);
    const m = await call("POST", "/api/bot/messages", { token: PEER_B_TOKEN, body: msg("tracker_update", { action: "record", tracker_id: t.id, value: 3 }) });
    expect(m.status).toBe(201);
    const got = await (await ui("GET", "/api/trackers/" + t.id)).json<{ tracker: { total: number; entry_count: number; version: number; entries: { id: string }[] } }>();
    expect(got.tracker.total).toBe(5);
    expect(got.tracker.entry_count).toBe(2);
    const stale = await ui("POST", "/api/trackers/" + t.id + "/entries", { value: 1, expected_version: 1 });
    expect(stale.status).toBe(409);
    expect((await ui("DELETE", "/api/trackers/" + t.id + "/entries/" + got.tracker.entries[0]!.id)).status).toBe(200);
    const upd = await ui("PATCH", "/api/trackers/" + t.id, { target: null });
    expect((await upd.json<{ tracker: { target: number | null } }>()).tracker.target).toBeNull();
    expect((await ui("DELETE", "/api/trackers/" + t.id)).status).toBe(200);
    const list = await (await ui("GET", "/api/trackers")).json<{ trackers: unknown[] }>();
    expect(list.trackers).toHaveLength(0);
  });

  it("stores untrusted text verbatim (escaped by the UI at render time)", async () => {
    const evil = "<img src=x onerror=alert(1)>";
    const c = await ui("POST", "/api/lists", { name: evil });
    expect(c.status).toBe(201);
    const all = await (await ui("GET", "/api/lists")).json<{ lists: { name: string }[] }>();
    expect(all.lists[0]!.name).toBe(evil);
  });
});

describe("SSRF validation of webhook URLs", () => {
  const bad = [
    "http://hooks.example.test/x",
    "https://localhost/x",
    "https://foo.localhost/x",
    "https://service.internal/x",
    "https://printer.local/x",
    "https://intranet/x",
    "https://127.0.0.1/x",
    "https://127.1/x",
    "https://10.0.0.1/x",
    "https://169.254.169.254/latest/meta-data",
    "https://0x7f000001/x",
    "https://2130706433/x",
    "https://[::1]/x",
    "https://[fd00::1]/x",
    "https://user:pass@hooks.example.test/x",
    "https://hooks.example.test:8443/x",
    "https://hooks.example.test/x#frag",
    "not a url",
    "",
  ];
  it.each(bad)("rejects %s", (u) => {
    expect(validateWebhookUrl(u).ok).toBe(false);
  });
  it.each(["https://hooks.example.test/x", "https://api.example.com/automations/webhook/abc?x=1", "https://hooks.example.test:443/x"])("accepts %s", (u) => {
    expect(validateWebhookUrl(u).ok).toBe(true);
  });
  it("exports the worker", () => {
    expect(exports.default.fetch).toBeTypeOf("function");
  });
});
