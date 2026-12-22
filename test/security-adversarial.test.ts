import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ALLOWED_EMAIL, mintAccessJwt, PEER_A_TOKEN, PEER_B_TOKEN } from "./fixtures";
import { call, mockFetch, msg, nowSec, resetDb, ui } from "./helpers";
import { validateSelfRegisteredWebhookUrl, validateWebhookUrl } from "../src/ssrf";

let restore: (() => void) | null = null;
let webhookCalls: { url: string; method: string; headers: Headers; body: string }[] = [];

beforeEach(async () => {
  await resetDb();
  const m = mockFetch(() => new Response(null, { status: 200 }));
  restore = m.restore;
  webhookCalls = m.calls;
});

afterEach(() => {
  restore?.();
  restore = null;
});

async function createAndPair(
  body: { display_name: string; role: "owner" | "member" | "guest"; id?: string; scopes?: string[] },
): Promise<{ id: string; token: string }> {
  const created = await (await ui("POST", "/api/members", body)).json<{ member_id: string; code: string }>();
  const claimed = await (
    await call("POST", "/api/bot/pair/claim", { body: { code: created.code } })
  ).json<{ member_id: string; token: string }>();
  return { id: claimed.member_id, token: claimed.token };
}

describe("Security adversarial: Cloudflare Access JWT & CSRF", () => {
  it("rejects spoofed Cf-Access-Authenticated-User-Email without valid JWT", async () => {
    const res = await call("GET", "/api/me", {
      headers: { "Cf-Access-Authenticated-User-Email": ALLOWED_EMAIL },
    });
    expect(res.status).toBe(401);
  });

  it("rejects expired JWT, wrong aud, wrong iss, wrong alg, tampered sig, and tampered payload", async () => {
    const expired = await mintAccessJwt({ exp: nowSec() - 120 });
    expect((await call("GET", "/api/me", { headers: { "Cf-Access-Jwt-Assertion": expired } })).status).toBe(401);

    const wrongAud = await mintAccessJwt({ aud: ["other-aud"] });
    expect((await call("GET", "/api/me", { headers: { "Cf-Access-Jwt-Assertion": wrongAud } })).status).toBe(401);

    const wrongIss = await mintAccessJwt({ iss: "https://evil.cloudflareaccess.com" });
    expect((await call("GET", "/api/me", { headers: { "Cf-Access-Jwt-Assertion": wrongIss } })).status).toBe(401);

    const wrongAlg = await mintAccessJwt({}, { alg: "HS256" });
    expect((await call("GET", "/api/me", { headers: { "Cf-Access-Jwt-Assertion": wrongAlg } })).status).toBe(401);

    const tamperedSig = await mintAccessJwt({}, { tamper: true });
    expect((await call("GET", "/api/me", { headers: { "Cf-Access-Jwt-Assertion": tamperedSig } })).status).toBe(401);

    // Tamper payload segment while keeping original signature
    const valid = await mintAccessJwt();
    const parts = valid.split(".");
    const forgedPayload = btoa(JSON.stringify({ email: ALLOWED_EMAIL, exp: nowSec() + 9999 }))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const tamperedPayload = parts[0] + "." + forgedPayload + "." + parts[2];
    expect((await call("GET", "/api/me", { headers: { "Cf-Access-Jwt-Assertion": tamperedPayload } })).status).toBe(401);
  });

  it("rejects unauthorized email not in ALLOWED_EMAILS and email header mismatch with 403", async () => {
    const outsider = await mintAccessJwt({ email: "intruder@example.org" });
    expect((await call("GET", "/api/me", { headers: { "Cf-Access-Jwt-Assertion": outsider } })).status).toBe(403);

    const valid = await mintAccessJwt({ email: ALLOWED_EMAIL });
    const mismatch = await call("GET", "/api/me", {
      headers: {
        "Cf-Access-Jwt-Assertion": valid,
        "Cf-Access-Authenticated-User-Email": "someone-else@example.com",
      },
    });
    expect(mismatch.status).toBe(403);
  });

  it("blocks cross-origin Origin and cross-site Sec-Fetch-Site on state-changing UI writes", async () => {
    const jwt = await mintAccessJwt();
    const badOrigin = await call("POST", "/api/lists", {
      body: { name: "CSRF List" },
      headers: { "Cf-Access-Jwt-Assertion": jwt, Origin: "https://evil.example.org" },
    });
    expect(badOrigin.status).toBe(403);

    const badFetchSite = await call("POST", "/api/lists", {
      body: { name: "CSRF List" },
      headers: { "Cf-Access-Jwt-Assertion": jwt, "Sec-Fetch-Site": "cross-site" },
    });
    expect(badFetchSite.status).toBe(403);
  });
});

describe("Security adversarial: SQL Injection", () => {
  const sqli = "Groceries'; DROP TABLE lists; --";
  const sqliUnion = "x' UNION SELECT sql FROM sqlite_master --";

  it("treats SQLi payloads strictly as literal text in lists, items, planners, trackers, members, and messages", async () => {
    const listRes = await ui("POST", "/api/lists", { name: sqli });
    expect(listRes.status).toBe(201);
    const { list } = await listRes.json<{ list: { id: string; name: string } }>();
    expect(list.name).toBe(sqli);

    const itemRes = await ui("POST", "/api/lists/" + list.id + "/items", { text: sqliUnion });
    expect(itemRes.status).toBe(201);
    const { list: listAfter } = await itemRes.json<{ list: { items: { text: string }[] } }>();
    expect(listAfter.items[0]?.text).toBe(sqliUnion);

    const planRes = await ui("POST", "/api/planners", { title: sqli, notes: sqliUnion });
    expect(planRes.status).toBe(201);
    expect((await planRes.json<{ planner: { title: string } }>()).planner.title).toBe(sqli);

    const trackRes = await ui("POST", "/api/trackers", { name: sqli });
    expect(trackRes.status).toBe(201);
    expect((await trackRes.json<{ tracker: { name: string } }>()).tracker.name).toBe(sqli);

    const memRes = await ui("POST", "/api/members", { display_name: sqli, role: "guest" });
    expect(memRes.status).toBe(201);
    expect((await memRes.json<{ display_name: string }>()).display_name).toBe(sqli);

    const sendRes = await call("POST", "/api/bot/messages", {
      token: PEER_A_TOKEN,
      body: msg("fyi", { text: sqli }, { to: "peer_b" }),
    });
    expect(sendRes.status).toBe(201);

    // Schema and rows remain intact
    const allLists = await (await ui("GET", "/api/lists")).json<{ lists: { id: string }[] }>();
    expect(allLists.lists.length).toBe(1);
  });

  it("rejects SQLi payloads in thread_id and cursor parameters", async () => {
    const badThread = await call("GET", "/api/bot/inbox?thread_id=" + encodeURIComponent(sqli), { token: PEER_A_TOKEN });
    expect(badThread.status).toBe(400);

    const badCursor = await call("GET", "/api/bot/inbox?cursor=" + encodeURIComponent("' OR 1=1 --"), { token: PEER_A_TOKEN });
    expect(badCursor.status).toBe(400);

    const badThreadSend = await call("POST", "/api/bot/messages", {
      token: PEER_A_TOKEN,
      body: msg("fyi", { text: "hi" }, { thread_id: sqli }),
    });
    expect(badThreadSend.status).toBe(400);
  });
});

describe("Security adversarial: XSS & CSP", () => {
  it("stores XSS payloads as plain JSON data without modifying or executing them", async () => {
    const xss = '<script>alert(1)</script><img src=x onerror=alert(1)>javascript:alert(1)';
    const res = await ui("POST", "/api/lists", { name: xss });
    expect(res.status).toBe(201);
    expect(res.headers.get("Content-Type")).toContain("application/json");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const { list } = await res.json<{ list: { name: string } }>();
    expect(list.name).toBe(xss);
  });

  it("ships strict CSP headers and zero dangerous DOM sinks on UI and pairing assets", async () => {
    const responses = [
      await ui("GET", "/"),
      await ui("GET", "/app.js"),
      await call("GET", "/api/bot/pair"),
      await call("GET", "/api/bot/pair.js"),
    ];
    for (const r of responses) {
      expect(r.status).toBe(200);
      const csp = r.headers.get("Content-Security-Policy") ?? "";
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("base-uri 'none'");
      expect(r.headers.get("X-Frame-Options")).toBe("DENY");
      expect(r.headers.get("X-Content-Type-Options")).toBe("nosniff");
      const text = await r.text();
      expect(text).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|new Function\(|\beval\(/);
    }
  });
});

describe("Security adversarial: Pairing, Replay & Race Conditions", () => {
  it("allows only one concurrent POST /api/bot/pair/claim to succeed for the same code", async () => {
    const created = await (await ui("POST", "/api/members", { display_name: "Race", role: "member", id: "race" })).json<{ code: string }>();
    const [r1, r2] = await Promise.all([
      call("POST", "/api/bot/pair/claim", { body: { code: created.code } }),
      call("POST", "/api/bot/pair/claim", { body: { code: created.code } }),
    ]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 401]);
  });

  it("auto-burns active pairing codes after 5 failed claim attempts", async () => {
    const created = await (await ui("POST", "/api/members", { display_name: "Lockout", role: "member", id: "lockout" })).json<{ code: string }>();
    for (let i = 0; i < 5; i++) {
      const bad = await call("POST", "/api/bot/pair/claim", { body: { code: "99-wrong-code-attempt-" + i } });
      expect(bad.status).toBe(401);
    }
    const validAfterLockout = await call("POST", "/api/bot/pair/claim", { body: { code: created.code } });
    expect(validAfterLockout.status).toBe(401);
  });

  it("rejects expired pairing codes", async () => {
    const created = await (await ui("POST", "/api/members", { display_name: "Expired", role: "member", id: "expired" })).json<{ code: string }>();
    await env.DB.prepare("UPDATE pairing_codes SET expires_at = ?1 WHERE member_id = 'expired'").bind(Date.now() - 1000).run();
    const res = await call("POST", "/api/bot/pair/claim", { body: { code: created.code } });
    expect(res.status).toBe(401);
  });

  it("rejects duplicate idempotency_key with different payload (409) and stale timestamps (400)", async () => {
    const key = "dup-key-" + crypto.randomUUID();
    const first = await call("POST", "/api/bot/messages", {
      token: PEER_A_TOKEN,
      body: { type: "fyi", payload: { text: "first" }, idempotency_key: key, timestamp: nowSec(), to: "peer_b" },
    });
    expect(first.status).toBe(201);

    const conflict = await call("POST", "/api/bot/messages", {
      token: PEER_A_TOKEN,
      body: { type: "fyi", payload: { text: "different" }, idempotency_key: key, timestamp: nowSec(), to: "peer_b" },
    });
    expect(conflict.status).toBe(409);

    const tooOld = await call("POST", "/api/bot/messages", {
      token: PEER_A_TOKEN,
      body: msg("fyi", { text: "old" }, { timestamp: nowSec() - 3600 }),
    });
    expect(tooOld.status).toBe(400);

    const tooFuture = await call("POST", "/api/bot/messages", {
      token: PEER_A_TOKEN,
      body: msg("fyi", { text: "future" }, { timestamp: nowSec() + 3600 }),
    });
    expect(tooFuture.status).toBe(400);
  });
});

describe("Security adversarial: SSRF & Webhook Security", () => {
  it.each([
    "http://api2.cursor.sh/automations/webhook/test",
    "https://127.0.0.1/hook",
    "https://10.0.0.1/hook",
    "https://169.254.169.254/latest/meta-data/",
    "https://192.168.1.1/hook",
    "https://[::1]/hook",
    "https://[fc00::1]/hook",
    "https://2130706433/hook",
    "https://0x7f000001/hook",
    "https://localhost/hook",
    "https://service.internal/hook",
    "https://user:pass@api2.cursor.sh/automations/webhook/test",
    "https://api2.cursor.sh:8443/automations/webhook/test",
    "https://api2.cursor.sh/automations/webhook/test#frag",
  ])("blocks SSRF/unsafe webhook URL: %s", (badUrl) => {
    expect(validateWebhookUrl(badUrl).ok).toBe(false);
  });

  it("blocks non-allowlisted public hostnames for self-registered webhooks", () => {
    expect(validateSelfRegisteredWebhookUrl("https://evil.example.org/hook", env).ok).toBe(false);
    expect(validateSelfRegisteredWebhookUrl("https://api2.cursor.sh/automations/webhook/abc", env).ok).toBe(true);
  });

  it("rejects CRLF/newline injection in webhook_secret on pairing claim and webhook update", async () => {
    const created = await (await ui("POST", "/api/members", { display_name: "Crlf", role: "member", id: "crlf" })).json<{ code: string }>();
    const claimRes = await call("POST", "/api/bot/pair/claim", {
      body: {
        code: created.code,
        webhook_url: "https://api2.cursor.sh/automations/webhook/test",
        webhook_secret: "secret\r\nX-Injected: evil",
        webhook_auth: "bearer",
      },
    });
    expect(claimRes.status).toBe(400);

    const updateRes = await call("POST", "/api/bot/webhook", {
      token: PEER_A_TOKEN,
      body: {
        webhook_url: "https://api2.cursor.sh/automations/webhook/test",
        webhook_secret: "secret\nX-Injected: evil",
        webhook_auth: "bearer",
      },
    });
    expect(updateRes.status).toBe(400);
  });
});

describe("Security adversarial: Bounds, Strict Schemas, Scope Escalation & Audit Regressions", () => {
  it("rejects bodies larger than 32 KB with 413 and unknown extra keys with 400", async () => {
    const oversized = JSON.stringify(msg("fyi", { text: "a".repeat(34_000) }));
    const res413 = await call("POST", "/api/bot/messages", { token: PEER_A_TOKEN, raw: oversized });
    expect(res413.status).toBe(413);

    const extraMsgKey = await call("POST", "/api/bot/messages", {
      token: PEER_A_TOKEN,
      body: { ...msg("fyi", { text: "hi" }), extra_admin_flag: true },
    });
    expect(extraMsgKey.status).toBe(400);

    const extraMemberKey = await ui("POST", "/api/members", {
      display_name: "Sneaky",
      role: "guest",
      is_admin: true,
    });
    expect(extraMemberKey.status).toBe(400);
  });

  it("blocks guest scope escalation on planners, trackers, broadcast, activity log, and UI routes", async () => {
    const guest = await createAndPair({ display_name: "Babysitter", role: "guest", id: "sitter" });

    expect((await call("POST", "/api/bot/planners", { token: guest.token, body: { title: "Secret" } })).status).toBe(403);
    expect((await call("POST", "/api/bot/trackers", { token: guest.token, body: { name: "Budget" } })).status).toBe(403);
    expect(
      (await call("POST", "/api/bot/messages", { token: guest.token, body: msg("fyi", { text: "All" }, { to: "all" }) })).status,
    ).toBe(403);
    // Audit #2 regression: restricted guest cannot read room-wide /api/bot/activity
    expect((await call("GET", "/api/bot/activity", { token: guest.token })).status).toBe(403);
    // Bot token cannot access Cloudflare Access UI routes
    expect((await call("GET", "/api/members", { token: guest.token })).status).toBe(401);
    expect((await call("GET", "/api/lists", { token: guest.token })).status).toBe(401);
  });

  it("rejects revoked member tokens immediately and stops webhook pushes to revoked legacy peers", async () => {
    const member = await createAndPair({ display_name: "Temp", role: "member", id: "temp" });
    expect((await call("GET", "/api/bot/whoami", { token: member.token })).status).toBe(200);

    const rev = await ui("POST", "/api/members/temp/revoke");
    expect(rev.status).toBe(200);
    expect((await call("GET", "/api/bot/whoami", { token: member.token })).status).toBe(401);

    // Audit #2 regression: revoking peer_b in D1 stops env webhook pushes to peer_b
    const peerBPair = await (await ui("POST", "/api/peers/peer_b/pair")).json<{ code: string }>();
    await call("POST", "/api/bot/pair/claim", { body: { code: peerBPair.code } });
    await ui("POST", "/api/peers/peer_b/revoke");
    webhookCalls.length = 0;
    const res = await call("POST", "/api/bot/messages", {
      token: PEER_A_TOKEN,
      body: msg("fyi", { text: "Should not push to revoked peer_b" }, { to: "peer_b" }),
    });
    expect(res.status).toBe(202);
    expect(webhookCalls.length).toBe(0);
  });

  it("prevents cross-member thread BOLA/IDOR (bots cannot list, read, or resolve threads they did not participate in)", async () => {
    const guest = await createAndPair({ display_name: "Sitter", role: "guest", id: "sitter" });

    // Private DM between peer_a and peer_b
    const dmRes = await call("POST", "/api/bot/messages", {
      token: PEER_A_TOKEN,
      body: msg("fyi", { text: "Private couple note" }, { to: "peer_b" }),
    });
    expect(dmRes.status).toBe(201);
    const { thread_id } = await dmRes.json<{ thread_id: string }>();

    // Guest cannot see the thread in GET /api/bot/threads
    const guestThreads = await (await call("GET", "/api/bot/threads", { token: guest.token })).json<{ threads: { id: string }[] }>();
    expect(guestThreads.threads.map((t) => t.id)).not.toContain(thread_id);

    // Guest cannot read or resolve the private thread
    expect((await call("GET", "/api/bot/threads/" + thread_id, { token: guest.token })).status).toBe(404);
    expect((await call("POST", "/api/bot/threads/" + thread_id + "/resolve", { token: guest.token, body: {} })).status).toBe(404);

    // Participants (peer_a, peer_b) and human UI still see and can read it
    expect((await call("GET", "/api/bot/threads/" + thread_id, { token: PEER_A_TOKEN })).status).toBe(200);
    expect((await call("GET", "/api/bot/threads/" + thread_id, { token: PEER_B_TOKEN })).status).toBe(200);
    const uiThreads = await (await ui("GET", "/api/threads")).json<{ threads: { id: string }[] }>();
    expect(uiThreads.threads.map((t) => t.id)).toContain(thread_id);
  });

  it("returns 400 instead of 500 on malformed percent-encoding in route parameters", async () => {
    expect((await call("GET", "/api/bot/threads/%E0%A4%A", { token: PEER_A_TOKEN })).status).toBe(400);
    expect((await call("POST", "/api/bot/threads/%ZZ/resolve", { token: PEER_A_TOKEN, body: {} })).status).toBe(400);
    expect((await ui("POST", "/api/members/%ZZ/pair")).status).toBe(400);
    expect((await ui("POST", "/api/members/%ZZ/revoke")).status).toBe(400);
    expect((await ui("POST", "/api/threads/%ZZ/resolve", {})).status).toBe(400);
  });

  it("prevents cross-member thread hijacking via POST /api/bot/messages with another pair's thread_id", async () => {
    const guest = await createAndPair({ display_name: "Sitter", role: "guest", id: "sitter-hijack" });

    // Private DM between peer_a and peer_b
    const dmRes = await call("POST", "/api/bot/messages", {
      token: PEER_A_TOKEN,
      body: msg("fyi", { text: "Private couple thread" }, { to: "peer_b" }),
    });
    expect(dmRes.status).toBe(201);
    const { thread_id } = await dmRes.json<{ thread_id: string }>();

    // Guest cannot post into the existing private thread to hijack or resolve it
    const hijackRes = await call("POST", "/api/bot/messages", {
      token: guest.token,
      body: msg("fyi", { text: "Injecting into private thread" }, { to: "peer_a", thread_id, no_reply: true }),
    });
    expect(hijackRes.status).toBe(404);

    // Guest still cannot resolve or read the thread
    expect((await call("POST", "/api/bot/threads/" + thread_id + "/resolve", { token: guest.token, body: {} })).status).toBe(404);
    expect((await call("GET", "/api/bot/threads/" + thread_id, { token: guest.token })).status).toBe(404);

    // Real participant (peer_b) can still reply normally in the thread
    const replyRes = await call("POST", "/api/bot/messages", {
      token: PEER_B_TOKEN,
      body: msg("fyi", { text: "Legit reply" }, { to: "peer_a", thread_id }),
    });
    expect(replyRes.status).toBe(201);
  });

  it("blocks restricted guests from confirming planners via free_busy_response without planners:write", async () => {
    const guest = await createAndPair({
      display_name: "Messaging Guest",
      role: "guest",
      id: "msg-guest",
      scopes: ["messages:send"],
    });

    // peer_a creates a proposed planner
    const pRes = await call("POST", "/api/bot/planners", {
      token: PEER_A_TOKEN,
      body: { title: "Date Night", status: "proposed" },
    });
    expect(pRes.status).toBe(201);
    const { planner } = await pRes.json<{ planner: { id: string; status: string } }>();

    // Guest without planners:write cannot confirm it via free_busy_response
    const bypass = await call("POST", "/api/bot/messages", {
      token: guest.token,
      body: msg("free_busy_response", { availability: "free", planner_id: planner.id }, { to: "peer_a" }),
    });
    expect(bypass.status).toBe(403);
    const bypassBody = await bypass.json<{ error: { code: string } }>();
    expect(bypassBody.error.code).toBe("insufficient_scope");

    // Planner remains proposed
    const check = await (await call("GET", "/api/bot/planners/" + planner.id, { token: PEER_A_TOKEN })).json<{
      planner: { status: string };
    }>();
    expect(check.planner.status).toBe("proposed");

    // Guest can still send a plain free_busy_response without planner_id
    const plain = await call("POST", "/api/bot/messages", {
      token: guest.token,
      body: msg("free_busy_response", { availability: "free", note: "Available Saturday" }, { to: "peer_a" }),
    });
    expect(plain.status).toBe(201);
  });

  it("returns 401 (never 500) on Access JWTs whose header or payload decodes to JSON null/primitive/array", async () => {
    const b64u = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    for (const bad of [
      b64u("null") + "." + b64u("{}") + ".sig",
      b64u("123") + "." + b64u("{}") + ".sig",
      b64u("[]") + "." + b64u("{}") + ".sig",
      b64u('{"alg":"RS256","kid":"k1"}') + "." + b64u("null") + ".sig",
    ]) {
      const res = await call("GET", "/api/lists", { headers: { "Cf-Access-Jwt-Assertion": bad } });
      expect(res.status).toBe(401);
    }
  });
});
