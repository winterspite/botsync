import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PEER_A_TOKEN, PEER_B_TOKEN } from "./fixtures";
import { call, mockFetch, msg, resetDb, ui } from "./helpers";
import worker from "../src/index";

const TEST_MASTER_KEY_HEX = "fedcba9876543210".repeat(4);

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

function envWith(overrides: Record<string, unknown>): Env {
  return { ...env, BOTSYNC_MASTER_KEY: TEST_MASTER_KEY_HEX, ...overrides } as Env;
}

async function fetchWithEnv(method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}, envOverrides: Record<string, unknown> = {}) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers["Authorization"] = "Bearer " + opts.token;
  let body: string | undefined;
  if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers["Content-Type"] = "application/json";
  }
  return worker.fetch(new Request("https://botsync.example.test" + path, { method, headers, body }), envWith(envOverrides), createExecutionContext());
}

async function createAndPairMember(
  input: { display_name: string; role?: "owner" | "member" | "guest"; scopes?: string[]; id?: string },
  webhook?: { url: string; secret?: string; auth?: "hmac" | "stripe" | "bearer" },
  envOverrides: Record<string, unknown> = {},
) {
  const createRes = await ui("POST", "/api/members", input);
  expect(createRes.status).toBe(201);
  const created = await createRes.json<{ member_id: string; code: string; role: string; scopes: string[]; pair_url: string }>();

  const claimBody: Record<string, unknown> = { code: created.code };
  if (webhook) {
    claimBody.webhook_url = webhook.url;
    if (webhook.secret) claimBody.webhook_secret = webhook.secret;
    if (webhook.auth) claimBody.webhook_auth = webhook.auth;
  }
  const claimRes = await fetchWithEnv(
    "POST",
    "/api/bot/pair/claim",
    { body: claimBody, headers: { "CF-Connecting-IP": "198.51.100.42" } },
    envOverrides,
  );
  expect(claimRes.status).toBe(200);
  const claimed = await claimRes.json<{
    member_id: string;
    display_name: string;
    role: string;
    scopes: string[];
    token: string;
    skill_markdown: string;
  }>();
  return { created, claimed };
}

describe("N-member host-owned rooms", () => {
  it("creates members with roles & scopes, pairs them via wormhole QR, and lists them via /api/members and /api/bot/whoami", async () => {
    const alice = await createAndPairMember({ display_name: "Alice", role: "owner", id: "alice" });
    const bob = await createAndPairMember({ display_name: "Bob", role: "member", id: "bob" });
    const caregiver = await createAndPairMember({ display_name: "Caregiver", role: "guest", id: "caregiver" });

    expect(alice.claimed.role).toBe("owner");
    expect(bob.claimed.role).toBe("member");
    expect(caregiver.claimed.role).toBe("guest");
    expect(caregiver.claimed.scopes).toEqual(["lists:read", "lists:write", "events:propose", "messages:send"]);

    // Duplicate explicit id is rejected with 409
    const dup = await ui("POST", "/api/members", { display_name: "Another Alice", id: "alice" });
    expect(dup.status).toBe(409);

    // UI GET /api/members returns all paired members + legacy env peers
    const listRes = await ui("GET", "/api/members");
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json<{ members: Array<{ id: string; role: string; source: string }> }>();
    const ids = listJson.members.map((m) => m.id);
    expect(ids).toEqual(expect.arrayContaining(["alice", "bob", "caregiver", "peer_a", "peer_b"]));

    // whoami returns member_id, role, scopes, and active members[]
    const whoRes = await fetchWithEnv("GET", "/api/bot/whoami", { token: alice.claimed.token }, { PEER_A_TOKEN: undefined, PEER_B_TOKEN: undefined });
    expect(whoRes.status).toBe(200);
    const who = await whoRes.json<{ member_id: string; role: string; members: Array<{ id: string }> }>();
    expect(who.member_id).toBe("alice");
    expect(who.role).toBe("owner");
    expect(who.members.map((m) => m.id)).toEqual(["alice", "bob", "caregiver"]);
  });

  it("enforces role and scope permissions on /api/bot/* routes and message side effects (403 insufficient_scope)", async () => {
    const noEnv = { PEER_A_TOKEN: undefined, PEER_B_TOKEN: undefined };
    const alice = await createAndPairMember({ display_name: "Alice", role: "owner", id: "alice" }, undefined, noEnv);
    const bob = await createAndPairMember({ display_name: "Bob", role: "member", id: "bob" }, undefined, noEnv);
    const guest = await createAndPairMember({ display_name: "Guest", role: "guest", id: "guest" }, undefined, noEnv);

    // Guest CAN read/write lists
    const listCreate = await fetchWithEnv("POST", "/api/bot/lists", { token: guest.claimed.token, body: { name: "Groceries" } }, noEnv);
    expect(listCreate.status).toBe(201);
    const listGet = await fetchWithEnv("GET", "/api/bot/lists", { token: guest.claimed.token }, noEnv);
    expect(listGet.status).toBe(200);

    // Guest CANNOT read or write planners or trackers
    for (const [method, path, body] of [
      ["GET", "/api/bot/planners", undefined],
      ["POST", "/api/bot/planners", { title: "Secret Plan" }],
      ["GET", "/api/bot/trackers", undefined],
      ["POST", "/api/bot/trackers", { name: "Budget" }],
    ] as const) {
      const r = await fetchWithEnv(method, path, { token: guest.claimed.token, body }, noEnv);
      expect(r.status, method + " " + path).toBe(403);
      expect((await r.json<{ error: { code: string } }>()).error.code).toBe("insufficient_scope");
    }

    // Guest CAN send direct 1-to-1 message and propose_event to alice
    const directFyi = await fetchWithEnv(
      "POST",
      "/api/bot/messages",
      { token: guest.claimed.token, body: msg("fyi", { text: "Kids ate dinner" }, { to: "alice" }) },
      noEnv,
    );
    expect(directFyi.status).toBe(202);

    const propose = await fetchWithEnv(
      "POST",
      "/api/bot/messages",
      {
        token: guest.claimed.token,
        body: msg("propose_event", { title: "Park pickup", starts_at: "2026-12-24T15:00:00-05:00" }, { to: "alice" }),
      },
      noEnv,
    );
    expect(propose.status).toBe(202);

    // Guest CANNOT broadcast (to: "all" or >1 recipient)
    const bcastAll = await fetchWithEnv(
      "POST",
      "/api/bot/messages",
      { token: guest.claimed.token, body: msg("fyi", { text: "Everyone!" }, { to: "all" }) },
      noEnv,
    );
    expect(bcastAll.status).toBe(403);
    expect((await bcastAll.json<{ error: { code: string } }>()).error.code).toBe("insufficient_scope");

    const bcastArr = await fetchWithEnv(
      "POST",
      "/api/bot/messages",
      { token: guest.claimed.token, body: msg("fyi", { text: "Both!" }, { to: ["alice", "bob"] }) },
      noEnv,
    );
    expect(bcastArr.status).toBe(403);

    // Guest CANNOT send plan_update or tracker_update messages
    const planMsg = await fetchWithEnv(
      "POST",
      "/api/bot/messages",
      { token: guest.claimed.token, body: msg("plan_update", { action: "create", title: "Sneaky" }, { to: "alice" }) },
      noEnv,
    );
    expect(planMsg.status).toBe(403);

    const trackerMsg = await fetchWithEnv(
      "POST",
      "/api/bot/messages",
      { token: guest.claimed.token, body: msg("tracker_update", { action: "create", name: "Sneaky" }, { to: "alice" }) },
      noEnv,
    );
    expect(trackerMsg.status).toBe(403);

    // Custom read-only member without lists:write gets 403 on list_update
    const reader = await createAndPairMember(
      { display_name: "Reader", role: "guest", scopes: ["lists:read", "messages:send"], id: "reader" },
      undefined,
      noEnv,
    );
    const listMsg = await fetchWithEnv(
      "POST",
      "/api/bot/messages",
      { token: reader.claimed.token, body: msg("list_update", { action: "create_list", name: "Blocked" }, { to: alice.claimed.member_id }) },
      noEnv,
    );
    expect(listMsg.status).toBe(403);
    void bob;
  });

  it("fans out webhooks in parallel for 3-member broadcasts and tracks per-member inbox and acks independently", async () => {
    const noEnv = { PEER_A_TOKEN: undefined, PEER_B_TOKEN: undefined };
    const alice = await createAndPairMember({ display_name: "Alice", role: "owner", id: "alice" }, undefined, noEnv);
    const bob = await createAndPairMember(
      { display_name: "Bob", role: "member", id: "bob" },
      { url: "https://api2.cursor.sh/automations/webhook/bob-hook", secret: "bob-secret-1234567890", auth: "bearer" },
      noEnv,
    );
    const carol = await createAndPairMember(
      { display_name: "Carol", role: "member", id: "carol" },
      { url: "https://api2.cursor.sh/automations/webhook/carol-hook", secret: "carol-secret-1234567890", auth: "bearer" },
      noEnv,
    );

    // Alice broadcasts to "all" (bob + carol)
    const sendRes = await fetchWithEnv(
      "POST",
      "/api/bot/messages",
      { token: alice.claimed.token, body: msg("fyi", { text: "Flight lands at 6pm" }, { to: "all" }) },
      noEnv,
    );
    expect(sendRes.status).toBe(201);
    const sent = await sendRes.json<{
      id: string;
      to: string;
      recipients: string[];
      no_reply: boolean;
      deliveries: Array<{ recipient_id: string; status: string; delivery: string }>;
    }>();
    expect(sent.to).toBe("all");
    expect(sent.recipients.sort()).toEqual(["bob", "carol"]);
    // Broadcast defaults to no_reply: true!
    expect(sent.no_reply).toBe(true);
    expect(sent.deliveries).toHaveLength(2);
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => c.url).sort()).toEqual([
      "https://api2.cursor.sh/automations/webhook/bob-hook",
      "https://api2.cursor.sh/automations/webhook/carol-hook",
    ]);

    // Both Bob and Carol see the message in their inbox; Alice does not
    const [aliceInbox, bobInbox, carolInbox] = await Promise.all([
      fetchWithEnv("GET", "/api/bot/inbox", { token: alice.claimed.token }, noEnv).then((r) => r.json<{ messages: Array<{ id: string }> }>()),
      fetchWithEnv("GET", "/api/bot/inbox", { token: bob.claimed.token }, noEnv).then((r) => r.json<{ messages: Array<{ id: string }> }>()),
      fetchWithEnv("GET", "/api/bot/inbox", { token: carol.claimed.token }, noEnv).then((r) => r.json<{ messages: Array<{ id: string }> }>()),
    ]);
    expect(aliceInbox.messages).toHaveLength(0);
    expect(bobInbox.messages.map((m) => m.id)).toEqual([sent.id]);
    expect(carolInbox.messages.map((m) => m.id)).toEqual([sent.id]);

    // Bob acks; Carol STILL has it in her inbox, and parent message is not yet fully acked
    const bobAck = await fetchWithEnv("POST", "/api/bot/inbox/" + sent.id + "/ack", { token: bob.claimed.token }, noEnv);
    expect(bobAck.status).toBe(200);
    const bobInboxAfter = await (await fetchWithEnv("GET", "/api/bot/inbox", { token: bob.claimed.token }, noEnv)).json<{ messages: unknown[] }>();
    const carolInboxAfter = await (await fetchWithEnv("GET", "/api/bot/inbox", { token: carol.claimed.token }, noEnv)).json<{ messages: unknown[] }>();
    expect(bobInboxAfter.messages).toHaveLength(0);
    expect(carolInboxAfter.messages).toHaveLength(1);

    const midStatus = await (await fetchWithEnv("GET", "/api/bot/messages/" + sent.id, { token: alice.claimed.token }, noEnv)).json<{
      status: string;
      deliveries: Array<{ recipient_id: string; status: string }>;
    }>();
    expect(midStatus.status).toBe("pushed");
    expect(midStatus.deliveries.find((d) => d.recipient_id === "bob")?.status).toBe("acked");
    expect(midStatus.deliveries.find((d) => d.recipient_id === "carol")?.status).toBe("pushed");

    // Carol acks -> now parent message status transitions to "acked"
    const carolAck = await fetchWithEnv("POST", "/api/bot/inbox/" + sent.id + "/ack", { token: carol.claimed.token }, noEnv);
    expect(carolAck.status).toBe(200);
    const finalStatus = await (await fetchWithEnv("GET", "/api/bot/messages/" + sent.id, { token: alice.claimed.token }, noEnv)).json<{ status: string }>();
    expect(finalStatus.status).toBe("acked");
  });

  it("supports direct 1-to-1 targeting in a 3-member room without leaking to third member", async () => {
    const noEnv = { PEER_A_TOKEN: undefined, PEER_B_TOKEN: undefined };
    const alice = await createAndPairMember({ display_name: "Alice", role: "owner", id: "alice" }, undefined, noEnv);
    const bob = await createAndPairMember({ display_name: "Bob", role: "member", id: "bob" }, undefined, noEnv);
    const carol = await createAndPairMember({ display_name: "Carol", role: "member", id: "carol" }, undefined, noEnv);

    const res = await fetchWithEnv(
      "POST",
      "/api/bot/messages",
      { token: alice.claimed.token, body: msg("fyi", { text: "Direct to Carol" }, { to: "carol" }) },
      noEnv,
    );
    expect(res.status).toBe(202);
    const sent = await res.json<{ id: string }>();

    const bobInbox = await (await fetchWithEnv("GET", "/api/bot/inbox", { token: bob.claimed.token }, noEnv)).json<{ messages: unknown[] }>();
    const carolInbox = await (await fetchWithEnv("GET", "/api/bot/inbox", { token: carol.claimed.token }, noEnv)).json<{ messages: Array<{ id: string }> }>();
    expect(bobInbox.messages).toHaveLength(0);
    expect(carolInbox.messages.map((m) => m.id)).toEqual([sent.id]);

    // Bob cannot ack Carol's message (404)
    const bobAck = await fetchWithEnv("POST", "/api/bot/inbox/" + sent.id + "/ack", { token: bob.claimed.token }, noEnv);
    expect(bobAck.status).toBe(404);
  });

  it("enforces broadcast storm protection (no_reply default + per-member thread cap)", async () => {
    const noEnv = { PEER_A_TOKEN: undefined, PEER_B_TOKEN: undefined };
    const alice = await createAndPairMember({ display_name: "Alice", role: "owner", id: "alice" }, undefined, noEnv);
    const bob = await createAndPairMember({ display_name: "Bob", role: "member", id: "bob" }, undefined, noEnv);
    await createAndPairMember({ display_name: "Carol", role: "member", id: "carol" }, undefined, noEnv);

    // 1. Default broadcast sets no_reply: true -> Bob's reply is rejected with 409 no_reply
    const b1 = await (
      await fetchWithEnv("POST", "/api/bot/messages", { token: alice.claimed.token, body: msg("fyi", { text: "Heads up" }, { to: "all" }) }, noEnv)
    ).json<{ thread_id: string }>();
    const r1 = await fetchWithEnv(
      "POST",
      "/api/bot/messages",
      { token: bob.claimed.token, body: msg("fyi", { text: "Reply" }, { to: "alice", thread_id: b1.thread_id }) },
      noEnv,
    );
    expect(r1.status).toBe(409);
    expect((await r1.json<{ error: { code: string } }>()).error.code).toBe("no_reply");

    // 2. Explicit no_reply: false allows replies, but per-member cap (default 3) stops Alice on her 4th message even when total hops < 6!
    const t2 = await (
      await fetchWithEnv(
        "POST",
        "/api/bot/messages",
        { token: alice.claimed.token, body: msg("fyi", { text: "Msg 1" }, { to: "all", no_reply: false }) },
        noEnv,
      )
    ).json<{ thread_id: string }>();
    // Alice sends #2 and #3 (total hops = 3, Alice count = 3)
    expect(
      (await fetchWithEnv("POST", "/api/bot/messages", { token: alice.claimed.token, body: msg("fyi", { text: "Msg 2" }, { to: "bob", thread_id: t2.thread_id }) }, noEnv)).status,
    ).toBe(202);
    expect(
      (await fetchWithEnv("POST", "/api/bot/messages", { token: alice.claimed.token, body: msg("fyi", { text: "Msg 3" }, { to: "carol", thread_id: t2.thread_id }) }, noEnv)).status,
    ).toBe(202);

    // Alice's 4th message in the same thread is blocked by MAX_REPLIES_PER_MEMBER_PER_THREAD (3), even though hop_count would be 4 <= 6
    const blocked = await fetchWithEnv(
      "POST",
      "/api/bot/messages",
      { token: alice.claimed.token, body: msg("fyi", { text: "Msg 4" }, { to: "bob", thread_id: t2.thread_id }) },
      noEnv,
    );
    expect(blocked.status).toBe(429);
    expect((await blocked.json<{ error: { code: string } }>()).error.code).toBe("member_thread_limit_exceeded");

    // Bob can still reply on that thread (his count is 0 < 3, hop is 4 <= 6)
    const bobReply = await fetchWithEnv(
      "POST",
      "/api/bot/messages",
      { token: bob.claimed.token, body: msg("fyi", { text: "Bob reply" }, { to: "alice", thread_id: t2.thread_id }) },
      noEnv,
    );
    expect(bobReply.status).toBe(202);
  });

  it("revokes a single member without disrupting other members, and stays backwards-compatible with PEER_A_TOKEN / PEER_B_TOKEN", async () => {
    const carol = await createAndPairMember({ display_name: "Carol", role: "member", id: "carol" });

    // Revoke Carol via UI
    const rev = await ui("POST", "/api/members/carol/revoke");
    expect(rev.status).toBe(200);

    // Carol's token is now 401
    expect((await call("GET", "/api/bot/whoami", { token: carol.claimed.token })).status).toBe(401);

    // Existing PEER_A_TOKEN and PEER_B_TOKEN still work seamlessly
    const whoA = await call("GET", "/api/bot/whoami", { token: PEER_A_TOKEN });
    expect(whoA.status).toBe(200);
    expect(await whoA.json()).toMatchObject({ member_id: "peer_a", peer: "peer_a", other_peer: "peer_b" });

    const sendAB = await call("POST", "/api/bot/messages", { token: PEER_A_TOKEN, body: msg("fyi", { text: "Still works" }) });
    expect(sendAB.status).toBe(201);

    const inboxB = await (await call("GET", "/api/bot/inbox", { token: PEER_B_TOKEN })).json<{ messages: Array<{ payload: { text: string } }> }>();
    expect(inboxB.messages[0]?.payload.text).toBe("Still works");
  });
});
