import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HOOK_A, HOOK_B, HOOK_SECRET_A, PEER_A_TOKEN, PEER_A_TOKEN_NEXT, PEER_B_TOKEN } from "./fixtures";
import { call, mockFetch, msg, nowSec, resetDb } from "./helpers";
import { hmacSha256Hex } from "../src/webhook";
import worker from "../src/index";

let restore: (() => void) | null = null;
let calls: ReturnType<typeof mockFetch>["calls"];
beforeEach(async () => {
  await resetDb();
  const m = mockFetch(() => new Response(null, { status: 200 }));
  restore = m.restore;
  calls = m.calls;
});
afterEach(() => {
  restore?.();
  restore = null;
});

function useHook(handler: Parameters<typeof mockFetch>[0]) {
  restore?.();
  const m = mockFetch(handler);
  restore = m.restore;
  calls = m.calls;
}

const send = (token: string, body: Record<string, unknown>) => call("POST", "/api/bot/messages", { token, body });

describe("health", () => {
  it("GET /api/health and /api/bot/health return 200 without secrets", async () => {
    for (const p of ["/api/health", "/health", "/api/bot/health"]) {
      const res = await call("GET", p);
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(JSON.parse(text)).toMatchObject({ ok: true, bot_api_configured: true });
      expect(text).not.toContain(PEER_A_TOKEN);
      expect(text).not.toContain("hooks.example");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    }
  });
  it("reports unconfigured bot API and returns 503 on bot routes", async () => {
    const bare = { ...env, PEER_A_TOKEN: undefined, PEER_B_TOKEN: undefined } as Env;
    const h = await worker.fetch(new Request("https://x.test/api/bot/health"), bare, createExecutionContext());
    expect(h.status).toBe(200);
    expect(await h.json()).toMatchObject({ ok: true, bot_api_configured: false });
    const r = await worker.fetch(new Request("https://x.test/api/bot/inbox", { headers: { Authorization: "Bearer " + PEER_A_TOKEN } }), bare, createExecutionContext());
    expect(r.status).toBe(503);
  });
});

describe("bot authentication", () => {
  it("rejects missing, malformed and wrong tokens", async () => {
    expect((await call("GET", "/api/bot/inbox")).status).toBe(401);
    for (const h of ["Basic abc", "Bearer", "Bearer a b", PEER_A_TOKEN]) {
      expect((await call("GET", "/api/bot/inbox", { headers: { Authorization: h } })).status).toBe(401);
    }
    for (const t of ["x".repeat(48), PEER_A_TOKEN.slice(0, -1), PEER_A_TOKEN + "a", PEER_A_TOKEN.toUpperCase()]) {
      expect((await call("GET", "/api/bot/inbox", { token: t })).status).toBe(401);
    }
  });
  it("derives identity from the token and accepts rotation (NEXT) tokens", async () => {
    const a = await (await call("GET", "/api/bot/whoami", { token: PEER_A_TOKEN })).json<{ peer: string; other_peer: string }>();
    expect(a).toMatchObject({ peer: "peer_a", other_peer: "peer_b" });
    const b = await (await call("GET", "/api/bot/whoami", { token: PEER_B_TOKEN })).json<{ peer: string }>();
    expect(b.peer).toBe("peer_b");
    const n = await (await call("GET", "/api/bot/whoami", { token: PEER_A_TOKEN_NEXT })).json<{ peer: string }>();
    expect(n.peer).toBe("peer_a");
  });
  it("whoami reports webhook configuration and pending count without leaking URLs", async () => {
    await send(PEER_A_TOKEN, msg("fyi", { text: "hi" }));
    const res = await call("GET", "/api/bot/whoami", { token: PEER_B_TOKEN });
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({
      member_id: "peer_b",
      display_name: "Peer B",
      role: "member",
      peer: "peer_b",
      other_peer: "peer_a",
      webhook_configured: true,
      other_peer_webhook_configured: true,
      pending_inbox_count: 1,
    });
    expect(text).not.toContain("hooks.example");
    expect(text).not.toContain(HOOK_SECRET_A);
  });
  it("does not echo tokens in errors", async () => {
    const bad = "guess-" + "z".repeat(40);
    const res = await call("GET", "/api/bot/inbox", { token: bad });
    expect(await res.text()).not.toContain(bad);
  });
  it("constant-time comparison helper", async () => {
    const { timingSafeEqualStrings } = await import("../src/util");
    expect(await timingSafeEqualStrings("abc", "abc")).toBe(true);
    expect(await timingSafeEqualStrings("abc", "abd")).toBe(false);
    expect(await timingSafeEqualStrings("abc", "abcd")).toBe(false);
  });
});

describe("webhook push", () => {
  it("pushes to the other peer's webhook with X-Hub-Signature-256 and marks delivered", async () => {
    const res = await send(PEER_A_TOKEN, msg("fyi", { text: "hello" }, { requires_owner_confirmation: true }));
    expect(res.status).toBe(201);
    const out = await res.json<{ id: string; status: string; delivery: string; thread_id: string }>();
    expect(out.status).toBe("pushed");
    expect(out.delivery).toBe("delivered");
    expect(calls).toHaveLength(1);
    const c = calls[0]!;
    expect(c.url).toBe(HOOK_B); // sender peer_a -> recipient peer_b
    expect(c.method).toBe("POST");
    expect(c.redirect).toBe("manual");
    const ts = c.headers.get("X-Botsync-Timestamp")!;
    const id = c.headers.get("X-Botsync-Message-Id")!;
    expect(id).toBe(out.id);
    const expected = "sha256=" + (await hmacSha256Hex(HOOK_SECRET_A.replace("-a-", "-b-"), ts + "." + id + "." + c.body));
    expect(c.headers.get("X-Hub-Signature-256")).toBe(expected);
    const payload = JSON.parse(c.body);
    expect(payload.type).toBe("botsync.message");
    expect(payload.message).toMatchObject({ id: out.id, from: "peer_a", to: "peer_b", type: "fyi", payload: { text: "hello" }, hop_count: 1, requires_owner_confirmation: true });
  });

  it("routes peer_b -> peer_a to peer_a's webhook", async () => {
    await send(PEER_B_TOKEN, msg("fyi", { text: "yo" }));
    expect(calls[0]!.url).toBe(HOOK_A);
  });

  it("falls back to inbox when the webhook fails, and records delivery in the audit log", async () => {
    useHook(() => new Response("no", { status: 503 }));
    const res = await send(PEER_A_TOKEN, msg("fyi", { text: "hello" }));
    expect(res.status).toBe(202);
    const out = await res.json<{ id: string; status: string; delivery: string; webhook_http_status: number }>();
    expect(out).toMatchObject({ status: "pending", delivery: "failed", webhook_http_status: 503 });
    const inbox = await (await call("GET", "/api/bot/inbox", { token: PEER_B_TOKEN })).json<{ messages: { id: string }[] }>();
    expect(inbox.messages.map((m) => m.id)).toEqual([out.id]);
    const act = await (await call("GET", "/api/bot/activity", { token: PEER_A_TOKEN })).json<{ activity: { action: string; details: Record<string, unknown> }[] }>();
    const sent = act.activity.find((a) => a.action === "message.send")!;
    expect(sent.details).toMatchObject({ delivery: "failed", webhook_http_status: 503 });
    expect(JSON.stringify(act)).not.toContain("hooks.example");
  });

  it("treats redirects as failure and does not follow them", async () => {
    useHook(() => new Response(null, { status: 302, headers: { Location: "https://127.0.0.1/" } }));
    const res = await send(PEER_A_TOKEN, msg("fyi", { text: "hello" }));
    expect(res.status).toBe(202);
    expect(calls).toHaveLength(1);
  });

  it("falls back to inbox when the webhook throws", async () => {
    useHook(() => {
      throw new TypeError("network down");
    });
    const res = await send(PEER_A_TOKEN, msg("fyi", { text: "hello" }));
    expect(res.status).toBe(202);
    expect((await res.json<{ delivery: string }>()).delivery).toBe("failed");
  });

  it("records inbox_only when the recipient has no webhook configured", async () => {
    const noHook = { ...env, PEER_B_WEBHOOK_URL: undefined } as Env;
    const res = await worker.fetch(
      new Request("https://x.test/api/bot/messages", {
        method: "POST",
        headers: { Authorization: "Bearer " + PEER_A_TOKEN, "Content-Type": "application/json" },
        body: JSON.stringify(msg("fyi", { text: "hello" })),
      }),
      noHook,
      createExecutionContext(),
    );
    expect(res.status).toBe(202);
    expect((await res.json<{ delivery: string }>()).delivery).toBe("inbox_only");
    expect(calls).toHaveLength(0);
  });

  it("ignores an unsafe configured webhook URL (SSRF) and uses inbox only", async () => {
    const bad = { ...env, PEER_B_WEBHOOK_URL: "https://127.0.0.1/hook" } as Env;
    const res = await worker.fetch(
      new Request("https://x.test/api/bot/messages", {
        method: "POST",
        headers: { Authorization: "Bearer " + PEER_A_TOKEN, "Content-Type": "application/json" },
        body: JSON.stringify(msg("fyi", { text: "hello" })),
      }),
      bad,
      createExecutionContext(),
    );
    expect(res.status).toBe(202);
    expect((await res.json<{ delivery: string }>()).delivery).toBe("inbox_only");
    expect(calls).toHaveLength(0);
  });

  it("caller cannot supply a webhook URL or sender", async () => {
    expect((await send(PEER_A_TOKEN, { ...msg("fyi", { text: "x" }), webhook_url: "https://evil.example/" })).status).toBe(400);
    expect((await send(PEER_A_TOKEN, { ...msg("fyi", { text: "x" }), from: "peer_b" })).status).toBe(400);
  });
});

describe("authorization of inbox", () => {
  it("a peer only sees and acks its own inbox", async () => {
    const out = await (await send(PEER_A_TOKEN, msg("fyi", { text: "for b" }))).json<{ id: string }>();
    const a = await (await call("GET", "/api/bot/inbox", { token: PEER_A_TOKEN })).json<{ messages: unknown[] }>();
    expect(a.messages).toHaveLength(0);
    expect((await call("POST", "/api/bot/inbox/" + out.id + "/ack", { token: PEER_A_TOKEN })).status).toBe(404);
    const ack = await call("POST", "/api/bot/inbox/" + out.id + "/ack", { token: PEER_B_TOKEN });
    expect(ack.status).toBe(200);
    expect(await ack.json()).toMatchObject({ status: "acked", already_acked: false });
    const again = await call("POST", "/api/bot/inbox/" + out.id + "/ack", { token: PEER_B_TOKEN });
    expect(await again.json()).toMatchObject({ already_acked: true });
    const b = await (await call("GET", "/api/bot/inbox", { token: PEER_B_TOKEN })).json<{ messages: unknown[] }>();
    expect(b.messages).toHaveLength(0);
  });
  it("sender can check status; recipient cannot use the sender endpoint", async () => {
    const out = await (await send(PEER_A_TOKEN, msg("fyi", { text: "x" }))).json<{ id: string }>();
    expect((await call("GET", "/api/bot/messages/" + out.id, { token: PEER_A_TOKEN })).status).toBe(200);
    expect((await call("GET", "/api/bot/messages/" + out.id, { token: PEER_B_TOKEN })).status).toBe(404);
  });
});

describe("idempotency and replay protection", () => {
  it("duplicate idempotency key returns the original without re-pushing", async () => {
    const body = msg("fyi", { text: "once" });
    const first = await send(PEER_A_TOKEN, body);
    const a = await first.json<{ id: string }>();
    const second = await send(PEER_A_TOKEN, { ...body, timestamp: nowSec() });
    expect(second.status).toBe(200);
    const b = await second.json<{ id: string; duplicate: boolean }>();
    expect(b.id).toBe(a.id);
    expect(b.duplicate).toBe(true);
    expect(calls).toHaveLength(1);
  });
  it("rejects key reuse with different content", async () => {
    const body = msg("fyi", { text: "once" });
    await send(PEER_A_TOKEN, body);
    expect((await send(PEER_A_TOKEN, { ...body, payload: { text: "twice" } })).status).toBe(409);
  });
  it("scopes idempotency keys per sender", async () => {
    const k = "same-key";
    expect((await send(PEER_A_TOKEN, msg("fyi", { text: "a" }, { idempotency_key: k }))).status).toBe(201);
    expect((await send(PEER_B_TOKEN, msg("fyi", { text: "b" }, { idempotency_key: k }))).status).toBe(201);
  });
  it("rejects stale and future timestamps", async () => {
    for (const ts of [nowSec() - 3600, nowSec() + 3600]) {
      const res = await send(PEER_A_TOKEN, msg("fyi", { text: "x" }, { timestamp: ts }));
      expect(res.status).toBe(400);
      expect((await res.json<{ error: { code: string } }>()).error.code).toBe("stale_timestamp");
    }
  });
});

describe("threads and loop protection", () => {
  it("creates a thread, tracks hops, and blocks replies beyond MAX_HOPS_PER_THREAD", async () => {
    let thread: string | undefined;
    let from = PEER_A_TOKEN;
    for (let hop = 1; hop <= 6; hop++) {
      const res = await send(from, msg("fyi", { text: "hop " + hop }, thread ? { thread_id: thread } : {}));
      expect(res.status, "hop " + hop).toBe(201);
      const out = await res.json<{ thread_id: string; hop_count: number }>();
      expect(out.hop_count).toBe(hop);
      thread = out.thread_id;
      from = from === PEER_A_TOKEN ? PEER_B_TOKEN : PEER_A_TOKEN;
    }
    const blocked = await send(from, msg("fyi", { text: "hop 7" }, { thread_id: thread }));
    expect(blocked.status).toBe(429);
    expect((await blocked.json<{ error: { code: string } }>()).error.code).toBe("hop_limit_exceeded");
    const t = await (await call("GET", "/api/bot/threads/" + thread, { token: PEER_A_TOKEN })).json<{ thread: { hops: number; status: string }; messages: unknown[] }>();
    expect(t.thread.hops).toBe(6);
    expect(t.thread.status).toBe("open");
    expect(t.messages).toHaveLength(6);
  });

  it("rejects a wrong explicit hop_count", async () => {
    const first = await (await send(PEER_A_TOKEN, msg("fyi", { text: "1" }))).json<{ thread_id: string }>();
    const res = await send(PEER_B_TOKEN, msg("fyi", { text: "2" }, { thread_id: first.thread_id, hop_count: 5 }));
    expect(res.status).toBe(409);
    expect((await send(PEER_A_TOKEN, msg("fyi", { text: "x" }, { hop_count: 3 }))).status).toBe(400);
  });

  it("no_reply blocks further messages in the thread", async () => {
    const first = await (await send(PEER_A_TOKEN, msg("fyi", { text: "final" }, { no_reply: true }))).json<{ thread_id: string }>();
    const res = await send(PEER_B_TOKEN, msg("fyi", { text: "reply" }, { thread_id: first.thread_id }));
    expect(res.status).toBe(409);
    expect((await res.json<{ error: { code: string } }>()).error.code).toBe("no_reply");
  });

  it("resolves threads and blocks new messages until reopened", async () => {
    const first = await (await send(PEER_A_TOKEN, msg("propose_event", { title: "Dinner", starts_at: "2026-12-24T18:00:00-05:00" }))).json<{ thread_id: string }>();
    const reply = await send(PEER_B_TOKEN, msg("free_busy_response", { availability: "free" }, { thread_id: first.thread_id }));
    expect(reply.status).toBe(201);
    const r = await call("POST", "/api/bot/threads/" + first.thread_id + "/resolve", { token: PEER_A_TOKEN, body: {} });
    expect(r.status).toBe(200);
    expect((await r.json<{ thread: { status: string } }>()).thread.status).toBe("resolved");
    const blocked = await send(PEER_B_TOKEN, msg("fyi", { text: "more" }, { thread_id: first.thread_id }));
    expect(blocked.status).toBe(409);
    const list = await (await call("GET", "/api/bot/threads?status=resolved", { token: PEER_B_TOKEN })).json<{ threads: { id: string }[] }>();
    expect(list.threads.map((t) => t.id)).toContain(first.thread_id);
    const open = await (await call("GET", "/api/bot/threads?status=open", { token: PEER_B_TOKEN })).json<{ threads: { id: string }[] }>();
    expect(open.threads.map((t) => t.id)).not.toContain(first.thread_id);
    await call("POST", "/api/bot/threads/" + first.thread_id + "/resolve", { token: PEER_A_TOKEN, body: { status: "open" } });
    expect((await send(PEER_B_TOKEN, msg("fyi", { text: "more" }, { thread_id: first.thread_id }))).status).toBe(201);
  });

  it("propose_event creates a proposed plan and a free response confirms it", async () => {
    const first = await (await send(PEER_A_TOKEN, msg("propose_event", { title: "Dinner", starts_at: "2026-12-24T18:00:00-05:00" }))).json<{ applied: { entity_id: string } }>();
    const pid = first.applied.entity_id;
    let p = await (await call("GET", "/api/bot/planners/" + pid, { token: PEER_B_TOKEN })).json<{ planner: { status: string } }>();
    expect(p.planner.status).toBe("proposed");
    await send(PEER_B_TOKEN, msg("free_busy_response", { availability: "free", planner_id: pid }));
    p = await (await call("GET", "/api/bot/planners/" + pid, { token: PEER_B_TOKEN })).json<{ planner: { status: string } }>();
    expect(p.planner.status).toBe("confirmed");
  });

  it("marks expired threads and rejects messages to them", async () => {
    const first = await (await send(PEER_A_TOKEN, msg("fyi", { text: "1" }, { ttl_seconds: 60 }))).json<{ thread_id: string }>();
    await env.DB.prepare("UPDATE threads SET expires_at = ?1").bind(Date.now() - 1).run();
    const t = await (await call("GET", "/api/bot/threads/" + first.thread_id, { token: PEER_A_TOKEN })).json<{ thread: { status: string } }>();
    expect(t.thread.status).toBe("expired");
    const res = await send(PEER_B_TOKEN, msg("fyi", { text: "2" }, { thread_id: first.thread_id }));
    expect(res.status).toBe(409);
  });

  it("filters inbox by thread_id and type", async () => {
    const a = await (await send(PEER_A_TOKEN, msg("fyi", { text: "1" }))).json<{ thread_id: string }>();
    await send(PEER_A_TOKEN, msg("propose_event", { title: "X", starts_at: "2026-12-24T18:00:00Z" }));
    const t = await (await call("GET", "/api/bot/inbox?thread_id=" + a.thread_id, { token: PEER_B_TOKEN })).json<{ messages: unknown[] }>();
    expect(t.messages).toHaveLength(1);
    const ty = await (await call("GET", "/api/bot/inbox?type=propose_event", { token: PEER_B_TOKEN })).json<{ messages: unknown[] }>();
    expect(ty.messages).toHaveLength(1);
  });
});

describe("inbox pagination, ttl", () => {
  it("returns oldest-first and paginates", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await (await send(PEER_A_TOKEN, msg("fyi", { text: "m" + i }))).json<{ id: string }>()).id);
    const p1 = await (await call("GET", "/api/bot/inbox?limit=2", { token: PEER_B_TOKEN })).json<{ messages: { id: string }[]; next_cursor: string | null }>();
    expect(p1.messages.map((m) => m.id)).toEqual(ids.slice(0, 2));
    const p2 = await (await call("GET", "/api/bot/inbox?limit=2&cursor=" + p1.next_cursor, { token: PEER_B_TOKEN })).json<{ messages: { id: string }[]; next_cursor: string | null }>();
    expect(p2.messages.map((m) => m.id)).toEqual(ids.slice(2, 4));
    const p3 = await (await call("GET", "/api/bot/inbox?limit=2&cursor=" + p2.next_cursor, { token: PEER_B_TOKEN })).json<{ messages: { id: string }[]; next_cursor: string | null }>();
    expect(p3.messages.map((m) => m.id)).toEqual(ids.slice(4));
    expect(p3.next_cursor).toBeNull();
  });
  it("excludes expired messages", async () => {
    const out = await (await send(PEER_A_TOKEN, msg("fyi", { text: "x" }, { ttl_seconds: 60 }))).json<{ id: string }>();
    await env.DB.prepare("UPDATE messages SET expires_at = ?1 WHERE id = ?2").bind(Date.now() - 1, out.id).run();
    const inbox = await (await call("GET", "/api/bot/inbox", { token: PEER_B_TOKEN })).json<{ messages: unknown[] }>();
    expect(inbox.messages).toHaveLength(0);
    expect((await call("POST", "/api/bot/inbox/" + out.id + "/ack", { token: PEER_B_TOKEN })).status).toBe(404);
  });
  it("rejects bad query params", async () => {
    for (const q of ["limit=0", "limit=101", "limit=abc", "cursor=!!!", "unknown=1", "type=bogus"]) {
      expect((await call("GET", "/api/bot/inbox?" + q, { token: PEER_B_TOKEN })).status, q).toBe(400);
    }
  });
});

describe("validation", () => {
  it("rejects bad content type, invalid JSON, non-objects", async () => {
    expect((await call("POST", "/api/bot/messages", { token: PEER_A_TOKEN, raw: "{}", contentType: "text/plain" })).status).toBe(415);
    expect((await call("POST", "/api/bot/messages", { token: PEER_A_TOKEN, raw: "{bad" })).status).toBe(400);
    for (const raw of ["[]", "null", "1"]) expect((await call("POST", "/api/bot/messages", { token: PEER_A_TOKEN, raw })).status).toBe(400);
  });
  it("rejects oversized bodies", async () => {
    expect((await send(PEER_A_TOKEN, msg("fyi", { text: "x".repeat(40 * 1024) }))).status).toBe(413);
  });
  it("rejects unknown types, unknown fields, and invalid payloads", async () => {
    const cases: Record<string, unknown>[] = [
      msg("unknown_type", { text: "x" }),
      { ...msg("fyi", { text: "x" }), extra: 1 },
      msg("fyi", { text: "x", extra: 1 }),
      msg("fyi", { text: "" }),
      msg("fyi", { text: "bad\u0000char" }),
      msg("propose_event", { title: "x" }),
      msg("propose_event", { title: "x", starts_at: "tomorrow" }),
      msg("propose_event", { title: "x", starts_at: "2026-12-24T18:00:00" }),
      msg("free_busy_response", { availability: "maybe" }),
      msg("list_update", { action: "add_item" }),
      msg("plan_update", { action: "update" }),
      msg("tracker_update", { action: "record", tracker_id: crypto.randomUUID() }),
      msg("fyi", { text: "x" }, { idempotency_key: "has space" }),
      msg("fyi", { text: "x" }, { timestamp: Date.now() }),
      msg("fyi", { text: "x" }, { ttl_seconds: 5 }),
      msg("fyi", { text: "x" }, { thread_id: "bad thread" }),
      msg("fyi", { text: "x" }, { no_reply: "yes" }),
    ];
    for (const c of cases) {
      const res = await send(PEER_A_TOKEN, c);
      expect(res.status, JSON.stringify(c).slice(0, 120)).toBe(400);
    }
  });
  it("wrong methods return 405", async () => {
    expect((await call("GET", "/api/bot/messages", { token: PEER_A_TOKEN })).status).toBe(405);
    expect((await call("POST", "/api/bot/inbox", { token: PEER_A_TOKEN })).status).toBe(405);
    expect((await call("GET", "/api/bot/nothing", { token: PEER_A_TOKEN })).status).toBe(404);
  });
});

describe("rate limiting", () => {
  it("limits writes per peer per minute", async () => {
    let limited: Response | null = null;
    for (let i = 0; i < 61; i++) {
      const res = await send(PEER_A_TOKEN, msg("fyi", { text: "x" }));
      if (res.status === 429) {
        limited = res;
        break;
      }
    }
    expect(limited).not.toBeNull();
    expect(Number(limited!.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect((await send(PEER_B_TOKEN, msg("fyi", { text: "x" }))).status).toBe(201);
  });
});
