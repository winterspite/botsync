import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ALLOWED_EMAIL, mintAccessJwt, PEER_A_TOKEN, PEER_B_TOKEN } from "./fixtures";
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

interface Sent {
  id: string;
  thread_id: string;
}

async function send(token: string, type: string, payload: unknown, overrides: Record<string, unknown> = {}): Promise<Sent> {
  const res = await call("POST", "/api/bot/messages", { token, body: msg(type, payload, overrides) });
  expect([201, 202]).toContain(res.status);
  return res.json<Sent>();
}

async function plannerStatus(id: string): Promise<string | null> {
  return (await env.DB.prepare("SELECT status FROM planners WHERE id = ?1").bind(id).first<{ status: string }>())?.status ?? null;
}

async function auditActions(): Promise<{ actor: string; actor_kind: string; action: string; entity_id: string | null }[]> {
  const rows = await env.DB.prepare("SELECT actor, actor_kind, action, entity_id FROM bot_activity ORDER BY seq ASC").all<{
    actor: string;
    actor_kind: string;
    action: string;
    entity_id: string | null;
  }>();
  return rows.results ?? [];
}

async function messageCount(): Promise<number> {
  return (await env.DB.prepare("SELECT COUNT(*) AS n FROM messages").first<{ n: number }>())?.n ?? -1;
}

interface ThreadSummary {
  id: string;
  status: string;
  participants: string[];
  message_count: number;
  last_message_at: string | null;
  last_message: { from: string; type: string; preview: string } | null;
}

interface ApprovalsBody {
  approvals: {
    kind: string;
    id: string;
    proposed_by: string;
    recipients?: string[];
    summary: string;
    details: Record<string, unknown>;
  }[];
  pending_count: number;
}

const approvals = async () => (await ui("GET", "/api/approvals")).json<ApprovalsBody>();

describe("Human Threads viewer API", () => {
  it("lists threads with participants, message count, latest preview and timestamp", async () => {
    const first = await send(PEER_A_TOKEN, "fyi", { text: "Are we free Saturday?" }, { to: "peer_b", no_reply: false });
    await send(PEER_B_TOKEN, "fyi", { text: "Yes,   after\nlunch <b>ok</b>" }, { thread_id: first.thread_id });

    const res = await ui("GET", "/api/threads");
    expect(res.status).toBe(200);
    const body = await res.json<{ threads: ThreadSummary[] }>();
    const t = body.threads.find((x) => x.id === first.thread_id);
    expect(t).toBeDefined();
    expect(t?.participants).toEqual(["peer_a", "peer_b"]);
    expect(t?.message_count).toBe(2);
    expect(t?.last_message?.from).toBe("peer_b");
    expect(t?.last_message?.type).toBe("fyi");
    // Previews collapse whitespace; markup is returned as plain text (the UI renders it via textContent).
    expect(t?.last_message?.preview).toBe("Yes, after lunch <b>ok</b>");
    expect(typeof t?.last_message_at).toBe("string");
  });

  it("keeps the bot thread list response unchanged", async () => {
    await send(PEER_A_TOKEN, "fyi", { text: "hi" }, { to: "peer_b" });
    const body = await (await call("GET", "/api/bot/threads", { token: PEER_A_TOKEN })).json<{ threads: Record<string, unknown>[] }>();
    expect(body.threads.length).toBe(1);
    expect(body.threads[0]).not.toHaveProperty("participants");
    expect(body.threads[0]).not.toHaveProperty("last_message");
  });

  it("returns the full chronological log with owner decisions on action proposals", async () => {
    const proposal = await send(PEER_A_TOKEN, "action_proposal", { summary: "Turn off the porch light" }, { to: "peer_b", no_reply: false });
    await send(PEER_B_TOKEN, "action_result", { status: "approved", in_reply_to: proposal.id }, { thread_id: proposal.thread_id });
    expect((await ui("POST", "/api/approvals/action_proposal/" + proposal.id, { decision: "approved" })).status).toBe(200);

    const res = await ui("GET", "/api/threads/" + proposal.thread_id);
    expect(res.status).toBe(200);
    const body = await res.json<{
      thread: { id: string; participants: string[]; message_count: number };
      messages: { id: string; type: string; hop_count: number; owner_decision: { decision: string; decided_by: string } | null }[];
    }>();
    expect(body.thread.participants).toEqual(["peer_a", "peer_b"]);
    expect(body.thread.message_count).toBe(2);
    expect(body.messages.map((m) => m.type)).toEqual(["action_proposal", "action_result"]);
    expect(body.messages[0]?.owner_decision?.decision).toBe("approved");
    expect(body.messages[0]?.owner_decision?.decided_by).toBe(ALLOWED_EMAIL);
    expect(body.messages[1]?.owner_decision).toBeNull();
  });

  it("validates thread detail ids and methods", async () => {
    expect((await ui("GET", "/api/threads/does-not-exist")).status).toBe(404);
    expect((await ui("GET", "/api/threads/bad%20id")).status).toBe(404);
    expect((await ui("GET", "/api/threads/%E0%A4%A")).status).toBe(400);
    const first = await send(PEER_A_TOKEN, "fyi", { text: "hi" }, { to: "peer_b" });
    expect((await ui("POST", "/api/threads/" + first.thread_id, {})).status).toBe(405);
    expect((await ui("GET", "/api/threads?status=bogus")).status).toBe(400);
  });

  it("requires Cloudflare Access for thread endpoints", async () => {
    const first = await send(PEER_A_TOKEN, "fyi", { text: "hi" }, { to: "peer_b" });
    expect((await call("GET", "/api/threads")).status).toBe(401);
    expect((await call("GET", "/api/threads/" + first.thread_id)).status).toBe(401);
    expect((await call("GET", "/api/threads/" + first.thread_id, { token: PEER_A_TOKEN })).status).toBe(401);
  });
});

describe("Human Approvals inbox API", () => {
  it("lists pending action proposals and proposed events with proposer and summary", async () => {
    const action = await send(PEER_A_TOKEN, "action_proposal", { action: "lights.off", target: "porch", summary: "Turn off porch light" }, { to: "peer_b" });
    await send(PEER_A_TOKEN, "fyi", { text: "not an approval" }, { to: "peer_b" });
    const ev = await send(PEER_B_TOKEN, "propose_event", { title: "Dinner", starts_at: "2026-12-24T18:30:00-05:00", location: "Home" }, { to: "peer_a" });
    const applied = await env.DB.prepare("SELECT applied_entity_id FROM messages WHERE id = ?1").bind(ev.id).first<{ applied_entity_id: string }>();

    const body = await approvals();
    expect(body.pending_count).toBe(2);
    const a = body.approvals.find((x) => x.kind === "action_proposal");
    expect(a?.id).toBe(action.id);
    expect(a?.proposed_by).toBe("peer_a");
    expect(a?.recipients).toEqual(["peer_b"]);
    expect(a?.summary).toBe("Turn off porch light");
    expect(a?.details.target).toBe("porch");
    const e = body.approvals.find((x) => x.kind === "event_proposal");
    expect(e?.id).toBe(applied?.applied_entity_id);
    expect(e?.proposed_by).toBe("peer_b");
    expect(e?.summary).toBe("Dinner");
    expect(e?.details.location).toBe("Home");
  });

  it("includes proposed planners created by humans and excludes confirmed/cancelled ones", async () => {
    const created = await (await ui("POST", "/api/planners", { title: "Brunch" })).json<{ planner: { id: string; created_by: string } }>();
    let body = await approvals();
    expect(body.approvals.map((x) => x.id)).toContain(created.planner.id);
    expect(body.approvals.find((x) => x.id === created.planner.id)?.proposed_by).toBe(ALLOWED_EMAIL);
    await ui("PATCH", "/api/planners/" + created.planner.id, { status: "confirmed" });
    body = await approvals();
    expect(body.approvals.map((x) => x.id)).not.toContain(created.planner.id);
    expect(body.pending_count).toBe(0);
  });

  it("records an action proposal approval in D1 and the audit log without sending bot messages", async () => {
    const action = await send(PEER_A_TOKEN, "action_proposal", { summary: "Unlock the side gate" }, { to: "peer_b" });
    const before = await messageCount();
    const res = await ui("POST", "/api/approvals/action_proposal/" + action.id, { decision: "approved" });
    expect(res.status).toBe(200);
    const body = await res.json<{ decision: { decision: string; decided_by: string }; already_decided: boolean }>();
    expect(body.decision.decision).toBe("approved");
    expect(body.decision.decided_by).toBe(ALLOWED_EMAIL);
    expect(body.already_decided).toBe(false);

    const row = await env.DB.prepare("SELECT decision, decided_by FROM owner_decisions WHERE kind = 'action_proposal' AND subject_id = ?1")
      .bind(action.id)
      .first<{ decision: string; decided_by: string }>();
    expect(row).toEqual({ decision: "approved", decided_by: ALLOWED_EMAIL });
    expect(await messageCount()).toBe(before);
    const audit = await auditActions();
    expect(audit.some((a) => a.action === "approval.approved" && a.entity_id === action.id && a.actor_kind === "human")).toBe(true);

    const after = await approvals();
    expect(after.pending_count).toBe(0);

    // The proposal stays flagged for owner confirmation in the recipient's inbox (bot semantics unchanged).
    const inbox = await (await call("GET", "/api/bot/inbox", { token: PEER_B_TOKEN })).json<{ messages: { id: string; requires_owner_confirmation: boolean }[] }>();
    expect(inbox.messages.find((m) => m.id === action.id)?.requires_owner_confirmation).toBe(true);
  });

  it("is idempotent for the same decision and rejects a conflicting re-decision", async () => {
    const action = await send(PEER_A_TOKEN, "action_proposal", { summary: "Order more filters" }, { to: "peer_b" });
    expect((await ui("POST", "/api/approvals/action_proposal/" + action.id, { decision: "declined" })).status).toBe(200);
    const again = await ui("POST", "/api/approvals/action_proposal/" + action.id, { decision: "declined" });
    expect(again.status).toBe(200);
    expect((await again.json<{ already_decided: boolean }>()).already_decided).toBe(true);
    const conflict = await ui("POST", "/api/approvals/action_proposal/" + action.id, { decision: "approved" });
    expect(conflict.status).toBe(409);
    expect((await conflict.json<{ error: { code: string } }>()).error.code).toBe("already_decided");
    const audits = (await auditActions()).filter((a) => a.action.startsWith("approval."));
    expect(audits.length).toBe(1);
    expect(audits[0]?.action).toBe("approval.declined");
  });

  it("approves an event proposal by confirming its planner, and declines by cancelling it", async () => {
    const a = await (await ui("POST", "/api/planners", { title: "Movie night" })).json<{ planner: { id: string } }>();
    const b = await (await ui("POST", "/api/planners", { title: "Hike" })).json<{ planner: { id: string } }>();

    const ok = await ui("POST", "/api/approvals/event_proposal/" + a.planner.id, { decision: "approved" });
    expect(ok.status).toBe(200);
    expect((await ok.json<{ planner_status: string }>()).planner_status).toBe("confirmed");
    expect(await plannerStatus(a.planner.id)).toBe("confirmed");

    const no = await ui("POST", "/api/approvals/event_proposal/" + b.planner.id, { decision: "declined" });
    expect(no.status).toBe(200);
    expect(await plannerStatus(b.planner.id)).toBe("cancelled");

    const repeat = await ui("POST", "/api/approvals/event_proposal/" + a.planner.id, { decision: "approved" });
    expect(repeat.status).toBe(200);
    expect((await repeat.json<{ already_decided: boolean }>()).already_decided).toBe(true);
    expect((await ui("POST", "/api/approvals/event_proposal/" + a.planner.id, { decision: "declined" })).status).toBe(409);
    expect(await plannerStatus(a.planner.id)).toBe("confirmed");

    const planners = await (await ui("GET", "/api/planners")).json<{ planners: { id: string; version: number }[] }>();
    expect(planners.planners.find((p) => p.id === a.planner.id)?.version).toBe(2);

    const audits = (await auditActions()).filter((x) => x.action.startsWith("approval.")).map((x) => x.action);
    expect(audits).toEqual(["approval.approved", "approval.declined"]);
    expect((await approvals()).pending_count).toBe(0);
  });

  it("lets an event proposal be decided again after a planner is moved back to proposed", async () => {
    const a = await (await ui("POST", "/api/planners", { title: "Game night" })).json<{ planner: { id: string } }>();
    await ui("POST", "/api/approvals/event_proposal/" + a.planner.id, { decision: "declined" });
    await ui("PATCH", "/api/planners/" + a.planner.id, { status: "proposed" });
    expect((await approvals()).pending_count).toBe(1);
    expect((await ui("POST", "/api/approvals/event_proposal/" + a.planner.id, { decision: "approved" })).status).toBe(200);
    expect(await plannerStatus(a.planner.id)).toBe("confirmed");
  });

  it("hides expired action proposals", async () => {
    const action = await send(PEER_A_TOKEN, "action_proposal", { summary: "Old proposal" }, { to: "peer_b" });
    await env.DB.prepare("UPDATE messages SET expires_at = ?1 WHERE id = ?2").bind(Date.now() - 1000, action.id).run();
    expect((await approvals()).pending_count).toBe(0);
    expect((await ui("POST", "/api/approvals/action_proposal/" + action.id, { decision: "approved" })).status).toBe(404);
  });

  it("rejects invalid kinds, ids, bodies and methods", async () => {
    const action = await send(PEER_A_TOKEN, "action_proposal", { summary: "Validate me" }, { to: "peer_b" });
    const fyi = await send(PEER_A_TOKEN, "fyi", { text: "hello" }, { to: "peer_b" });
    expect((await ui("POST", "/api/approvals/list_update/" + action.id, { decision: "approved" })).status).toBe(404);
    expect((await ui("POST", "/api/approvals/action_proposal/not-a-uuid", { decision: "approved" })).status).toBe(404);
    expect((await ui("POST", "/api/approvals/action_proposal/" + crypto.randomUUID(), { decision: "approved" })).status).toBe(404);
    expect((await ui("POST", "/api/approvals/action_proposal/" + fyi.id, { decision: "approved" })).status).toBe(404);
    expect((await ui("POST", "/api/approvals/action_proposal/" + action.id, { decision: "maybe" })).status).toBe(400);
    expect((await ui("POST", "/api/approvals/action_proposal/" + action.id, { decision: "approved", extra: 1 })).status).toBe(400);
    expect((await ui("POST", "/api/approvals/action_proposal/" + action.id, {})).status).toBe(400);
    expect((await ui("GET", "/api/approvals/action_proposal/" + action.id)).status).toBe(405);
    expect((await ui("POST", "/api/approvals", { decision: "approved" })).status).toBe(405);
    expect((await ui("GET", "/api/approvals?limit=0")).status).toBe(400);
    expect((await ui("GET", "/api/approvals?bogus=1")).status).toBe(400);
    const jwt = await mintAccessJwt();
    const wrongType = await call("POST", "/api/approvals/action_proposal/" + action.id, {
      raw: "decision=approved",
      contentType: "application/x-www-form-urlencoded",
      headers: { "Cf-Access-Jwt-Assertion": jwt },
    });
    expect(wrongType.status).toBe(415);
    expect((await approvals()).pending_count).toBe(1);
  });

  it("requires Access and blocks cross-site decisions", async () => {
    const action = await send(PEER_A_TOKEN, "action_proposal", { summary: "Guarded" }, { to: "peer_b" });
    expect((await call("GET", "/api/approvals")).status).toBe(401);
    expect((await call("GET", "/api/approvals", { token: PEER_B_TOKEN })).status).toBe(401);
    expect((await call("POST", "/api/approvals/action_proposal/" + action.id, { body: { decision: "approved" } })).status).toBe(401);
    expect((await call("POST", "/api/approvals/action_proposal/" + action.id, { token: PEER_B_TOKEN, body: { decision: "approved" } })).status).toBe(401);

    const jwt = await mintAccessJwt();
    const crossOrigin = await call("POST", "/api/approvals/action_proposal/" + action.id, {
      body: { decision: "approved" },
      headers: { "Cf-Access-Jwt-Assertion": jwt, Origin: "https://evil.example.org" },
    });
    expect(crossOrigin.status).toBe(403);
    const crossSite = await call("POST", "/api/approvals/action_proposal/" + action.id, {
      body: { decision: "approved" },
      headers: { "Cf-Access-Jwt-Assertion": jwt, "Sec-Fetch-Site": "cross-site" },
    });
    expect(crossSite.status).toBe(403);
    const outsider = await mintAccessJwt({ email: "intruder@example.org" });
    expect(
      (await call("POST", "/api/approvals/action_proposal/" + action.id, { body: { decision: "approved" }, headers: { "Cf-Access-Jwt-Assertion": outsider } }))
        .status,
    ).toBe(403);
    expect((await approvals()).pending_count).toBe(1);
  });
});

describe("Threads and Approvals UI", () => {
  it("adds Threads and Approvals tabs with a pending-count badge", async () => {
    const html = await (await ui("GET", "/")).text();
    expect(html).toContain('data-tab="threads"');
    expect(html).toContain('data-tab="approvals"');
    expect(html).toContain('id="approvals-badge" hidden');
    expect(html.indexOf('data-tab="approvals"')).toBeLessThan(html.indexOf('data-tab="activity"'));
  });

  it("renders threads, thread logs and approvals with safe DOM APIs and Approve/Decline actions", async () => {
    const js = await (await ui("GET", "/app.js")).text();
    for (const needle of [
      "async function renderThreads()",
      "async function renderThreadDetail(id)",
      "async function renderApprovals()",
      "threads: renderThreads",
      "approvals: renderApprovals",
      '"/api/approvals/"',
      '"Approve"',
      '"Decline"',
      "refreshApprovalsBadge()",
    ]) {
      expect(js).toContain(needle);
    }
    expect(js).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  });
});
