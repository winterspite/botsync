import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PEER_A_TOKEN, PEER_B_TOKEN } from "./fixtures";
import { call, mockFetch, msg, resetDb, ui } from "./helpers";

let restore: (() => void) | null = null;
beforeEach(async () => {
  await resetDb();
  restore = mockFetch(() => new Response(null, { status: 200 })).restore;
});
afterEach(() => {
  restore?.();
  restore = null;
});

async function createAndPair(body: {
  display_name: string;
  role: "owner" | "member" | "guest";
  id?: string;
  scopes?: string[];
}): Promise<{ id: string; token: string }> {
  const created = await (await ui("POST", "/api/members", body)).json<{ member_id: string; code: string }>();
  const claimed = await (await call("POST", "/api/bot/pair/claim", { body: { code: created.code }, headers: { "CF-Connecting-IP": "198.51.100.77" } })).json<{ member_id: string; token: string }>();
  return { id: claimed.member_id, token: claimed.token };
}

interface InboxMsg {
  id: string;
  from: string;
  type: string;
  thread_id: string;
  no_reply: boolean;
  requires_owner_confirmation: boolean;
  applied: unknown;
  payload: Record<string, unknown>;
}

async function inbox(token: string, query = ""): Promise<InboxMsg[]> {
  const res = await call("GET", "/api/bot/inbox" + query, { token });
  expect(res.status).toBe(200);
  return (await res.json<{ messages: InboxMsg[] }>()).messages;
}

async function sharedCounts(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const t of ["lists", "list_items", "planners", "trackers", "tracker_entries"]) {
    out[t] = (await env.DB.prepare("SELECT COUNT(*) AS n FROM " + t).first<{ n: number }>())?.n ?? -1;
  }
  return out;
}

async function storedConfirm(id: string): Promise<number | null> {
  return (await env.DB.prepare("SELECT requires_owner_confirmation AS c FROM messages WHERE id = ?1").bind(id).first<{ c: number }>())?.c ?? null;
}

describe("query_request / query_response / action_proposal / action_result", () => {
  it("delivers a read-only query and its response in one thread without touching shared state", async () => {
    const before = await sharedCounts();
    const q = await call("POST", "/api/bot/messages", {
      token: PEER_A_TOKEN,
      body: msg("query_request", { subject: "thermostat", target: "upstairs", parameters: { detail: "setpoint" } }, { to: "peer_b" }),
    });
    expect([201, 202]).toContain(q.status);
    const sent = await q.json<{ id: string; thread_id: string; applied: unknown }>();
    expect(sent.applied).toBeNull();

    const got = await inbox(PEER_B_TOKEN);
    expect(got).toHaveLength(1);
    expect(got[0]!.type).toBe("query_request");
    expect(got[0]!.requires_owner_confirmation).toBe(false);
    expect(got[0]!.payload).toEqual({ subject: "thermostat", target: "upstairs", parameters: { detail: "setpoint" } });

    const r = await call("POST", "/api/bot/messages", {
      token: PEER_B_TOKEN,
      body: msg("query_response", { in_reply_to: sent.id, status: "ok", answer: "68 F", data: { setpoint: 68 } }, { to: "peer_a", thread_id: sent.thread_id }),
    });
    expect([201, 202]).toContain(r.status);
    const back = await inbox(PEER_A_TOKEN, "?type=query_response");
    expect(back).toHaveLength(1);
    expect(back[0]!.payload.status).toBe("ok");
    expect(back[0]!.thread_id).toBe(sent.thread_id);
    expect(await sharedCounts()).toEqual(before);
  });

  it("forces requires_owner_confirmation: true on action_proposal even when the sender sends false", async () => {
    const before = await sharedCounts();
    for (const flag of [false, undefined, true]) {
      const overrides: Record<string, unknown> = { to: "peer_b" };
      if (flag !== undefined) overrides.requires_owner_confirmation = flag;
      const res = await call("POST", "/api/bot/messages", {
        token: PEER_A_TOKEN,
        body: msg("action_proposal", { action: "set_temperature", target: "upstairs", parameters: { value: 68 } }, overrides),
      });
      expect([201, 202]).toContain(res.status);
      const { id } = await res.json<{ id: string }>();
      expect(await storedConfirm(id)).toBe(1);
    }
    const got = await inbox(PEER_B_TOKEN, "?type=action_proposal");
    expect(got).toHaveLength(3);
    for (const m of got) {
      expect(m.requires_owner_confirmation).toBe(true);
      expect(m.applied).toBeNull();
    }
    expect(await sharedCounts()).toEqual(before);
  });

  it("does not force confirmation on other new types and never applies side effects", async () => {
    const before = await sharedCounts();
    for (const [type, payload] of [
      ["query_request", { text: "Is the garage closed?" }],
      ["query_response", { status: "denied" }],
      ["action_result", { status: "declined", summary: "Owner declined" }],
    ] as const) {
      const res = await call("POST", "/api/bot/messages", {
        token: PEER_A_TOKEN,
        body: msg(type, payload, { to: "peer_b", requires_owner_confirmation: false }),
      });
      expect([201, 202]).toContain(res.status);
      const { id } = await res.json<{ id: string }>();
      expect(await storedConfirm(id)).toBe(0);
    }
    // A planner_id smuggled inside parameters is inert data, not a mutation.
    const p = await call("POST", "/api/bot/planners", { token: PEER_A_TOKEN, body: { title: "Trip", status: "proposed" } });
    const { planner } = await p.json<{ planner: { id: string } }>();
    const smuggle = await call("POST", "/api/bot/messages", {
      token: PEER_A_TOKEN,
      body: msg("action_proposal", { action: "confirm", parameters: { planner_id: planner.id, status: "confirmed" } }, { to: "peer_b" }),
    });
    expect([201, 202]).toContain(smuggle.status);
    const check = await (await call("GET", "/api/bot/planners/" + planner.id, { token: PEER_A_TOKEN })).json<{ planner: { status: string } }>();
    expect(check.planner.status).toBe("proposed");
    const after = await sharedCounts();
    expect(after.planners).toBe(before.planners! + 1);
    expect(after.lists).toBe(before.lists);
  });

  it("delivers action_result back to the proposer", async () => {
    const p = await (await call("POST", "/api/bot/messages", {
      token: PEER_A_TOKEN,
      body: msg("action_proposal", { summary: "Set upstairs to 68" }, { to: "peer_b" }),
    })).json<{ id: string; thread_id: string }>();
    const r = await call("POST", "/api/bot/messages", {
      token: PEER_B_TOKEN,
      body: msg("action_result", { in_reply_to: p.id, status: "executed", details: "Thermostat set to 68" }, { to: "peer_a", thread_id: p.thread_id }),
    });
    expect([201, 202]).toContain(r.status);
    const got = await inbox(PEER_A_TOKEN, "?type=action_result");
    expect(got).toHaveLength(1);
    expect(got[0]!.payload.status).toBe("executed");
    expect(got[0]!.requires_owner_confirmation).toBe(false);
  });

  it("rejects malformed payloads for the new types (strict objects, enums, required content)", async () => {
    const bad: [string, unknown][] = [
      ["query_request", {}],
      ["query_request", { target: "only-target" }],
      ["query_request", { subject: "x", extra: 1 }],
      ["query_request", { subject: "x", parameters: ["not", "object"] }],
      ["query_response", {}],
      ["query_response", { status: "maybe", answer: "x" }],
      ["query_response", { status: "ok" }],
      ["action_proposal", {}],
      ["action_proposal", { target: "x" }],
      ["action_proposal", { action: "x", list_id: "y" }],
      ["action_result", {}],
      ["action_result", { status: "ok" }],
    ];
    for (const [type, payload] of bad) {
      const res = await call("POST", "/api/bot/messages", { token: PEER_A_TOKEN, body: msg(type, payload, { to: "peer_b" }) });
      expect(res.status, type + " " + JSON.stringify(payload)).toBe(400);
    }
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages").first<{ n: number }>();
    expect(n?.n).toBe(0);
  });

  it("shows readable summaries for the new types in the Bot Activity log", async () => {
    await call("POST", "/api/bot/messages", { token: PEER_A_TOKEN, body: msg("query_request", { subject: "garage door" }, { to: "peer_b" }) });
    await call("POST", "/api/bot/messages", { token: PEER_A_TOKEN, body: msg("action_proposal", { action: "lights_off" }, { to: "peer_b" }) });
    const act = await (await ui("GET", "/api/activity?limit=10")).json<{ activity: { summary: string; details: { type?: string } | null }[] }>();
    const summaries = act.activity.map((a) => a.summary).join("\n");
    expect(summaries).toContain("Query (read-only): garage door");
    expect(summaries).toContain("Needs owner confirmation: lights_off");
    expect(act.activity.map((a) => a.details?.type)).toEqual(expect.arrayContaining(["query_request", "action_proposal"]));
  });
});

describe("Security adversarial: least-privilege messaging member, scopes, threads & loops for new types", () => {
  it("lets a messages-only member exchange queries/proposals but blocks lists, planners, trackers and activity", async () => {
    const ha = await createAndPair({ display_name: "Home Assistant", role: "member", id: "home_assistant", scopes: ["messages:read", "messages:send"] });
    const who = await (await call("GET", "/api/bot/whoami", { token: ha.token })).json<{ member_id: string; scopes: string[] }>();
    expect(who.member_id).toBe("home_assistant");
    expect(who.scopes).toEqual(["messages:read", "messages:send"]);

    for (const path of ["/api/bot/lists", "/api/bot/planners", "/api/bot/trackers", "/api/bot/activity"]) {
      const res = await call("GET", path, { token: ha.token });
      expect(res.status, path).toBe(403);
      expect((await res.json<{ error: { code: string } }>()).error.code).toBe("insufficient_scope");
    }
    for (const [type, payload] of [
      ["list_update", { action: "create_list", name: "x" }],
      ["plan_update", { action: "create", title: "x" }],
      ["tracker_update", { action: "create", name: "x" }],
      ["propose_event", { title: "x", starts_at: "2026-12-24T18:00:00Z" }],
    ] as const) {
      expect((await call("POST", "/api/bot/messages", { token: ha.token, body: msg(type, payload, { to: "peer_a" }) })).status, type).toBe(403);
    }

    const q = await call("POST", "/api/bot/messages", { token: PEER_A_TOKEN, body: msg("query_request", { text: "Garage?" }, { to: "home_assistant" }) });
    expect([201, 202]).toContain(q.status);
    const { id, thread_id } = await q.json<{ id: string; thread_id: string }>();
    expect((await inbox(ha.token)).map((m) => m.type)).toEqual(["query_request"]);
    const ans = await call("POST", "/api/bot/messages", {
      token: ha.token,
      body: msg("query_response", { in_reply_to: id, status: "ok", answer: "closed" }, { to: "peer_a", thread_id }),
    });
    expect(ans.status).toSatisfy((x: number) => x === 201 || x === 202);

    // Broadcast requires messages:broadcast, which the messaging-only member lacks.
    const bc = await call("POST", "/api/bot/messages", { token: ha.token, body: msg("action_result", { status: "denied" }, { to: "all" }) });
    expect(bc.status).toBe(403);
  });

  it("blocks members without messages:send from sending the new types", async () => {
    const ro = await createAndPair({ display_name: "Read Only", role: "guest", id: "reader", scopes: ["lists:read"] });
    for (const [type, payload] of [
      ["query_request", { text: "x" }],
      ["query_response", { status: "ok", answer: "x" }],
      ["action_proposal", { action: "x" }],
      ["action_result", { status: "declined" }],
    ] as const) {
      const res = await call("POST", "/api/bot/messages", { token: ro.token, body: msg(type, payload, { to: "peer_a" }) });
      expect(res.status, type).toBe(403);
      expect((await res.json<{ error: { code: string } }>()).error.code).toBe("insufficient_scope");
    }
  });

  it("blocks non-participants from injecting query/action messages into another pair's thread", async () => {
    const outsider = await createAndPair({ display_name: "Outsider", role: "member", id: "outsider" });
    const dm = await (await call("POST", "/api/bot/messages", { token: PEER_A_TOKEN, body: msg("query_request", { text: "private" }, { to: "peer_b" }) })).json<{
      thread_id: string;
    }>();
    for (const [type, payload] of [
      ["query_response", { status: "ok", answer: "fake" }],
      ["action_proposal", { action: "fake" }],
      ["action_result", { status: "executed" }],
    ] as const) {
      const res = await call("POST", "/api/bot/messages", {
        token: outsider.token,
        body: msg(type, payload, { to: "peer_a", thread_id: dm.thread_id }),
      });
      expect(res.status, type).toBe(404);
    }
    expect((await call("GET", "/api/bot/threads/" + dm.thread_id, { token: outsider.token })).status).toBe(404);
  });

  it("applies hop limits, per-member thread caps, and broadcast no_reply defaults to the new types", async () => {
    // Broadcast default no_reply
    const bc = await call("POST", "/api/bot/messages", { token: PEER_A_TOKEN, body: msg("query_request", { text: "status?" }, { to: "all" }) });
    expect([201, 202]).toContain(bc.status);
    const bcBody = await bc.json<{ no_reply: boolean; thread_id: string }>();
    expect(bcBody.no_reply).toBe(true);
    const blocked = await call("POST", "/api/bot/messages", {
      token: PEER_B_TOKEN,
      body: msg("query_response", { status: "ok", answer: "ok" }, { to: "peer_a", thread_id: bcBody.thread_id }),
    });
    expect(blocked.status).toBe(409);

    // Hop limit and per-member cap in a ping-pong thread
    const first = await (await call("POST", "/api/bot/messages", { token: PEER_A_TOKEN, body: msg("query_request", { text: "q1" }, { to: "peer_b" }) })).json<{
      thread_id: string;
    }>();
    const t = first.thread_id;
    const seq: [string, string, string, Record<string, unknown>][] = [
      [PEER_B_TOKEN, "query_response", "peer_a", { status: "ok", answer: "a1" }],
      [PEER_A_TOKEN, "action_proposal", "peer_b", { action: "a" }],
      [PEER_B_TOKEN, "action_result", "peer_a", { status: "declined" }],
      [PEER_A_TOKEN, "query_request", "peer_b", { text: "q2" }],
      [PEER_B_TOKEN, "query_response", "peer_a", { status: "ok", answer: "a2" }],
    ];
    for (const [tok, type, to, payload] of seq) {
      const r = await call("POST", "/api/bot/messages", { token: tok, body: msg(type, payload, { to, thread_id: t }) });
      expect(r.status, type).toSatisfy((x: number) => x === 201 || x === 202);
    }
    // 6 messages so far; the 7th exceeds MAX_HOPS_PER_THREAD (6)
    const hop = await call("POST", "/api/bot/messages", { token: PEER_A_TOKEN, body: msg("action_proposal", { action: "again" }, { to: "peer_b", thread_id: t }) });
    expect(hop.status).toBe(429);
    expect((await hop.json<{ error: { code: string } }>()).error.code).toBe("hop_limit_exceeded");

    // Per-member cap (3 per member per thread)
    const t2 = (await (await call("POST", "/api/bot/messages", { token: PEER_A_TOKEN, body: msg("query_request", { text: "p" }, { to: "peer_b" }) })).json<{ thread_id: string }>()).thread_id;
    const order: [string, string][] = [[PEER_B_TOKEN, "peer_a"], [PEER_A_TOKEN, "peer_b"], [PEER_B_TOKEN, "peer_a"], [PEER_A_TOKEN, "peer_b"], [PEER_B_TOKEN, "peer_a"]];
    for (const [tok, to] of order) {
      expect((await call("POST", "/api/bot/messages", { token: tok, body: msg("query_response", { status: "error" }, { to, thread_id: t2 }) })).status).toSatisfy((x: number) => x === 201 || x === 202);
    }
    const cap = await call("POST", "/api/bot/messages", { token: PEER_B_TOKEN, body: msg("action_result", { status: "error" }, { to: "peer_a", thread_id: t2 }) });
    expect(cap.status).toBe(429);
    // With defaults (6 hops, 3 per member) the hop limit trips first; either loop guard is acceptable here.
    expect(["hop_limit_exceeded", "member_thread_limit_exceeded"]).toContain((await cap.json<{ error: { code: string } }>()).error.code);
  });
});
