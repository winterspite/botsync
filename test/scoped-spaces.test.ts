import { beforeEach, describe, expect, it } from "vitest";
import { INDEX_HTML, APP_JS } from "../src/ui";
import { mintAccessJwt, PEER_A_TOKEN } from "./fixtures";
import { call, mockFetch, msg, resetDb, ui } from "./helpers";

async function createAndPairMember(input: {
  display_name: string;
  role: "owner" | "member" | "guest";
  id?: string;
  scopes?: string[];
  spaces?: { space_id: string; role: "view" | "use" | "edit" }[];
}): Promise<{ id: string; token: string }> {
  const createRes = await ui("POST", "/api/members", input);
  expect(createRes.status, await createRes.clone().text()).toBe(201);
  const created = (await createRes.json()) as { member_id: string; code: string };
  const claimRes = await call("POST", "/api/bot/pair/claim", { body: { code: created.code } });
  expect(claimRes.status, await claimRes.clone().text()).toBe(200);
  const claimed = (await claimRes.json()) as { token: string };
  return { id: created.member_id, token: claimed.token };
}

describe("Phase 3: Multiple Scoped Spaces & Per-Space Roles", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("seeds default 'household' space and preserves 100% backwards compatibility without space_id", async () => {
    const mf = mockFetch();
    try {
      const spRes = await ui("GET", "/api/spaces");
      expect(spRes.status).toBe(200);
      const { spaces } = (await spRes.json()) as { spaces: { id: string; name: string; is_default: boolean }[] };
      expect(spaces.some((s) => s.id === "household" && s.is_default)).toBe(true);

      // Legacy env peer_a creates list, planner, tracker without space_id -> defaults to 'household'
      const lRes = await call("POST", "/api/bot/lists", { token: PEER_A_TOKEN, body: { name: "Groceries" } });
      expect(lRes.status).toBe(201);
      const { list } = (await lRes.json()) as { list: { id: string; space_id: string } };
      expect(list.space_id).toBe("household");

      const pRes = await call("POST", "/api/bot/planners", { token: PEER_A_TOKEN, body: { title: "Dinner" } });
      expect(pRes.status).toBe(201);
      const { planner } = (await pRes.json()) as { planner: { id: string; space_id: string } };
      expect(planner.space_id).toBe("household");

      const tRes = await call("POST", "/api/bot/trackers", { token: PEER_A_TOKEN, body: { name: "Miles" } });
      expect(tRes.status).toBe(201);
      const { tracker } = (await tRes.json()) as { tracker: { id: string; space_id: string } };
      expect(tracker.space_id).toBe("household");

      // Legacy env peer_a sees household via /api/bot/spaces
      const bsRes = await call("GET", "/api/bot/spaces", { token: PEER_A_TOKEN });
      expect(bsRes.status).toBe(200);
      const { spaces: botSpaces } = (await bsRes.json()) as { spaces: { id: string; role: string }[] };
      expect(botSpaces).toHaveLength(1);
      expect(botSpaces[0]?.id).toBe("household");
      expect(botSpaces[0]?.role).toBe("edit");
    } finally {
      mf.restore();
    }
  });

  it("supports human CRUD on spaces, blocks deleting 'household', and guards non-empty deletes", async () => {
    const mf = mockFetch();
    try {
      // Create space with auto-slug
      const c1 = await ui("POST", "/api/spaces", { name: "Topsail Beach", description: "Rental house", icon: "🏖️" });
      expect(c1.status).toBe(201);
      const { space: topsail } = (await c1.json()) as { space: { id: string; name: string; icon: string | null; is_default: boolean } };
      expect(topsail.id).toBe("topsail-beach");
      expect(topsail.is_default).toBe(false);

      // Duplicate explicit id returns 409
      const dup = await ui("POST", "/api/spaces", { name: "Other", id: "topsail-beach" });
      expect(dup.status).toBe(409);

      // Patch space
      const p1 = await ui("PATCH", "/api/spaces/" + topsail.id, { name: "Topsail", icon: "🌊" });
      expect(p1.status).toBe(200);
      const { space: updated } = (await p1.json()) as { space: { name: string; icon: string | null } };
      expect(updated.name).toBe("Topsail");
      expect(updated.icon).toBe("🌊");

      // Cannot delete default household space
      const delDef = await ui("DELETE", "/api/spaces/household");
      expect(delDef.status).toBe(400);
      expect((await delDef.json<{ error: { code: string } }>()).error.code).toBe("cannot_delete_default_space");

      // Put a list + item + comment in Topsail
      const lr = await ui("POST", "/api/lists", { name: "Turnover", space_id: topsail.id });
      expect(lr.status).toBe(201);
      const { list } = (await lr.json()) as { list: { id: string } };
      const ir = await ui("POST", `/api/lists/${list.id}/items`, { text: "Restock coffee" });
      const itemId = ((await ir.json()) as { list: { items: { id: string }[] } }).list.items[0]?.id as string;
      await ui("POST", `/api/lists/${list.id}/items/${itemId}/comments`, { body: "Check filters too" });

      // Deleting non-empty space without ?force=true returns 409
      const delNonEmpty = await ui("DELETE", "/api/spaces/" + topsail.id);
      expect(delNonEmpty.status).toBe(409);
      expect((await delNonEmpty.json<{ error: { code: string } }>()).error.code).toBe("space_not_empty");

      // Deleting with ?force=true cascades cleanly
      const delForce = await ui("DELETE", "/api/spaces/" + topsail.id + "?force=true");
      expect(delForce.status).toBe(200);
      expect((await ui("GET", "/api/lists/" + list.id)).status).toBe(404);

      // Verify audit log recorded space lifecycle
      const actRes = await ui("GET", "/api/activity?limit=20");
      const { activity } = (await actRes.json()) as { activity: { action: string }[] };
      const actions = activity.map((a) => a.action);
      expect(actions).toContain("space.create");
      expect(actions).toContain("space.update");
      expect(actions).toContain("space.delete");
    } finally {
      mf.restore();
    }
  });

  it("enforces strict cross-space isolation across REST API, comments, activity, and bot messages", async () => {
    const mf = mockFetch();
    try {
      // Create 'topsail' space
      expect((await ui("POST", "/api/spaces", { name: "Topsail", id: "topsail" })).status).toBe(201);

      // Create household resources
      const hhList = ((await (await ui("POST", "/api/lists", { name: "Household Private", space_id: "household" })).json()) as { list: { id: string } }).list;
      const hhItem = ((await (await ui("POST", `/api/lists/${hhList.id}/items`, { text: "Secret chore" })).json()) as { list: { items: { id: string }[] } }).list.items[0]?.id as string;
      const hhComment = ((await (await ui("POST", `/api/lists/${hhList.id}/items/${hhItem}/comments`, { body: "Private note" })).json()) as { comment: { id: string } }).comment;
      const hhPlanner = ((await (await ui("POST", "/api/planners", { title: "Family Dinner", space_id: "household" })).json()) as { planner: { id: string } }).planner;
      const hhTracker = ((await (await ui("POST", "/api/trackers", { name: "Family Budget", space_id: "household" })).json()) as { tracker: { id: string } }).tracker;

      // Create topsail resources
      const tsList = ((await (await ui("POST", "/api/lists", { name: "Topsail Supplies", space_id: "topsail" })).json()) as { list: { id: string } }).list;
      const tsPlanner = ((await (await ui("POST", "/api/planners", { title: "Cleaner Visit", space_id: "topsail" })).json()) as { planner: { id: string } }).planner;
      const tsTracker = ((await (await ui("POST", "/api/trackers", { name: "Rental Nights", space_id: "topsail" })).json()) as { tracker: { id: string } }).tracker;

      // Create a bot scoped ONLY to 'topsail' (even with full member token scopes!)
      const topsailBot = await createAndPairMember({
        display_name: "Topsail Manager",
        id: "topsail-bot",
        role: "member",
        spaces: [{ space_id: "topsail", role: "edit" }],
      });

      // /api/bot/spaces only lists 'topsail'
      const bs = (await (await call("GET", "/api/bot/spaces", { token: topsailBot.token })).json()) as { spaces: { id: string; role: string }[] };
      expect(bs.spaces.map((s) => s.id)).toEqual(["topsail"]);
      expect(bs.spaces[0]?.role).toBe("edit");

      // Collection GETs filter out 'household' completely
      const lists = (await (await call("GET", "/api/bot/lists", { token: topsailBot.token })).json()) as { lists: { id: string }[] };
      expect(lists.lists.map((l) => l.id)).toEqual([tsList.id]);

      const planners = (await (await call("GET", "/api/bot/planners", { token: topsailBot.token })).json()) as { planners: { id: string }[] };
      expect(planners.planners.map((p) => p.id)).toEqual([tsPlanner.id]);

      const trackers = (await (await call("GET", "/api/bot/trackers", { token: topsailBot.token })).json()) as { trackers: { id: string }[] };
      expect(trackers.trackers.map((t) => t.id)).toEqual([tsTracker.id]);

      // Explicit ?space_id=household is denied (403)
      expect((await call("GET", "/api/bot/lists?space_id=household", { token: topsailBot.token })).status).toBe(403);
      expect((await call("GET", "/api/bot/planners?space_id=household", { token: topsailBot.token })).status).toBe(403);
      expect((await call("GET", "/api/bot/trackers?space_id=household", { token: topsailBot.token })).status).toBe(403);

      // Direct access to ANY household resource by UUID is denied (403)
      for (const [method, path, body] of [
        ["GET", `/api/bot/lists/${hhList.id}`, undefined],
        ["PATCH", `/api/bot/lists/${hhList.id}`, { name: "Hacked" }],
        ["DELETE", `/api/bot/lists/${hhList.id}`, undefined],
        ["POST", `/api/bot/lists/${hhList.id}/items`, { text: "Injected" }],
        ["PATCH", `/api/bot/lists/${hhList.id}/items/${hhItem}`, { checked: true }],
        ["DELETE", `/api/bot/lists/${hhList.id}/items/${hhItem}`, undefined],
        ["GET", `/api/bot/lists/${hhList.id}/items/${hhItem}/comments`, undefined],
        ["POST", `/api/bot/lists/${hhList.id}/items/${hhItem}/comments`, { body: "Snooping" }],
        ["DELETE", `/api/bot/lists/${hhList.id}/items/${hhItem}/comments/${hhComment.id}`, undefined],
        ["GET", `/api/bot/planners/${hhPlanner.id}`, undefined],
        ["PATCH", `/api/bot/planners/${hhPlanner.id}`, { status: "cancelled" }],
        ["DELETE", `/api/bot/planners/${hhPlanner.id}`, undefined],
        ["GET", `/api/bot/planners/${hhPlanner.id}/comments`, undefined],
        ["POST", `/api/bot/planners/${hhPlanner.id}/comments`, { body: "Hi" }],
        ["GET", `/api/bot/trackers/${hhTracker.id}`, undefined],
        ["POST", `/api/bot/trackers/${hhTracker.id}/entries`, { value: 999 }],
        ["POST", "/api/bot/lists", { name: "Default goes to household" }],
        ["GET", "/api/bot/activity", undefined],
      ] as const) {
        const res = await call(method, path, { token: topsailBot.token, body });
        expect(res.status, `${method} ${path}`).toBe(403);
      }

      // Structured bot message targeting a household list is also blocked with 403 (and does NOT mutate!)
      const msgRes = await call("POST", "/api/bot/messages", {
        token: topsailBot.token,
        body: msg("list_update", { action: "add_item", list_id: hhList.id, text: "Sneaky item" }, { to: "peer_a" }),
      });
      expect(msgRes.status).toBe(403);
      const hhAfter = (await (await ui("GET", `/api/lists/${hhList.id}`)).json()) as { list: { items: { text: string }[] } };
      expect(hhAfter.list.items.map((i) => i.text)).toEqual(["Secret chore"]);

      // Meanwhile, topsailBot CAN create and mutate inside 'topsail'
      const tsCreate = await call("POST", "/api/bot/lists", { token: topsailBot.token, body: { name: "Deck Repair", space_id: "topsail" } });
      expect(tsCreate.status).toBe(201);
    } finally {
      mf.restore();
    }
  });

  it("enforces per-space view / use / edit roles even when bearer token has full write scopes", async () => {
    const mf = mockFetch();
    try {
      expect((await ui("POST", "/api/spaces", { name: "Trip", id: "trip" })).status).toBe(201);

      const list = ((await (await ui("POST", "/api/lists", { name: "Packing", space_id: "trip" })).json()) as { list: { id: string } }).list;
      const itemId = ((await (await ui("POST", `/api/lists/${list.id}/items`, { text: "Passport" })).json()) as { list: { items: { id: string }[] } }).list.items[0]?.id as string;
      const humanComment = ((await (await ui("POST", `/api/lists/${list.id}/items/${itemId}/comments`, { body: "Human comment" })).json()) as { comment: { id: string } }).comment;
      const planner = ((await (await ui("POST", "/api/planners", { title: "Flight", space_id: "trip" })).json()) as { planner: { id: string } }).planner;
      const tracker = ((await (await ui("POST", "/api/trackers", { name: "Trip Budget", space_id: "trip" })).json()) as { tracker: { id: string } }).tracker;

      // Full-scope member bot, but only 'view' in 'trip'
      const bot = await createAndPairMember({
        display_name: "Trip Helper",
        id: "trip-bot",
        role: "member",
        spaces: [{ space_id: "trip", role: "view" }],
      });

      // ---- ROLE: view ----
      expect((await call("GET", `/api/bot/lists/${list.id}`, { token: bot.token })).status).toBe(200);
      expect((await call("GET", `/api/bot/lists/${list.id}/items/${itemId}/comments`, { token: bot.token })).status).toBe(200);
      expect((await call("GET", `/api/bot/planners/${planner.id}`, { token: bot.token })).status).toBe(200);
      expect((await call("GET", `/api/bot/trackers/${tracker.id}`, { token: bot.token })).status).toBe(200);

      // All writes fail with 403 insufficient_space_role
      for (const [method, path, body] of [
        ["POST", `/api/bot/lists/${list.id}/items`, { text: "Charger" }],
        ["PATCH", `/api/bot/lists/${list.id}/items/${itemId}`, { checked: true }],
        ["POST", `/api/bot/lists/${list.id}/items/${itemId}/comments`, { body: "Can I comment?" }],
        ["PATCH", `/api/bot/planners/${planner.id}`, { status: "confirmed" }],
        ["POST", `/api/bot/trackers/${tracker.id}/entries`, { value: 50 }],
        ["POST", "/api/bot/lists", { name: "New list", space_id: "trip" }],
      ] as const) {
        const res = await call(method, path, { token: bot.token, body });
        expect(res.status, `view ${method} ${path}`).toBe(403);
        expect((await res.json<{ error: { code: string } }>()).error.code).toBe("insufficient_space_role");
      }

      // ---- Upgrade to ROLE: use ----
      const upUse = await ui("PUT", "/api/spaces/trip/members/trip-bot", { role: "use" });
      expect(upUse.status).toBe(200);

      // 'use' CAN add/check items, post & delete OWN comments, RSVP planners, record tracker entries
      expect((await call("POST", `/api/bot/lists/${list.id}/items`, { token: bot.token, body: { text: "Charger" } })).status).toBe(201);
      const ownCommentRes = await call("POST", `/api/bot/lists/${list.id}/items/${itemId}/comments`, {
        token: bot.token,
        body: { body: "Bot comment" },
      });
      expect(ownCommentRes.status).toBe(201);
      const ownCommentId = ((await ownCommentRes.json()) as { comment: { id: string } }).comment.id;

      // 'use' CANNOT delete someone else's comment, but CAN delete its own
      expect((await call("DELETE", `/api/bot/lists/${list.id}/items/${itemId}/comments/${humanComment.id}`, { token: bot.token })).status).toBe(403);
      expect((await call("DELETE", `/api/bot/lists/${list.id}/items/${itemId}/comments/${ownCommentId}`, { token: bot.token })).status).toBe(200);

      // 'use' CAN RSVP planner (status/notes) and log tracker entry
      expect((await call("PATCH", `/api/bot/planners/${planner.id}`, { token: bot.token, body: { status: "confirmed" } })).status).toBe(200);
      expect((await call("POST", `/api/bot/trackers/${tracker.id}/entries`, { token: bot.token, body: { value: 42 } })).status).toBe(201);

      // 'use' CANNOT create/rename/delete whole lists, reschedule/delete planners, or create/delete trackers
      for (const [method, path, body] of [
        ["POST", "/api/bot/lists", { name: "Extra", space_id: "trip" }],
        ["PATCH", `/api/bot/lists/${list.id}`, { name: "Renamed" }],
        ["DELETE", `/api/bot/lists/${list.id}`, undefined],
        ["POST", "/api/bot/planners", { title: "Hotel", space_id: "trip" }],
        ["PATCH", `/api/bot/planners/${planner.id}`, { title: "Renamed Flight" }],
        ["DELETE", `/api/bot/planners/${planner.id}`, undefined],
        ["POST", "/api/bot/trackers", { name: "Steps", space_id: "trip" }],
        ["PATCH", `/api/bot/trackers/${tracker.id}`, { name: "Renamed Budget" }],
        ["DELETE", `/api/bot/trackers/${tracker.id}`, undefined],
      ] as const) {
        const res = await call(method, path, { token: bot.token, body });
        expect(res.status, `use ${method} ${path}`).toBe(403);
        expect((await res.json<{ error: { code: string } }>()).error.code).toBe("insufficient_space_role");
      }

      // ---- Upgrade to ROLE: edit ----
      expect((await ui("PUT", "/api/spaces/trip/members/trip-bot", { role: "edit" })).status).toBe(200);
      expect((await call("POST", "/api/bot/lists", { token: bot.token, body: { name: "Snacks", space_id: "trip" } })).status).toBe(201);
      expect((await call("PATCH", `/api/bot/planners/${planner.id}`, { token: bot.token, body: { title: "Updated Flight" } })).status).toBe(200);
      expect((await call("DELETE", `/api/bot/lists/${list.id}/items/${itemId}/comments/${humanComment.id}`, { token: bot.token })).status).toBe(200);

      // ---- Remove from space -> immediately revoked ----
      expect((await ui("DELETE", "/api/spaces/trip/members/trip-bot")).status).toBe(200);
      expect((await call("GET", `/api/bot/lists/${list.id}`, { token: bot.token })).status).toBe(403);
    } finally {
      mf.restore();
    }
  });

  it("supports ?space_id filtering, validates inputs, enforces CSRF, and keeps UI XSS-safe", async () => {
    const mf = mockFetch();
    try {
      await ui("POST", "/api/spaces", { name: "Concerts", id: "concerts" });
      await ui("POST", "/api/lists", { name: "Household List", space_id: "household" });
      await ui("POST", "/api/lists", { name: "Concert List", space_id: "concerts" });

      const all = (await (await ui("GET", "/api/lists")).json()) as { lists: { name: string }[] };
      expect(all.lists.map((l) => l.name)).toEqual(["Household List", "Concert List"]);

      const onlyConcerts = (await (await ui("GET", "/api/lists?space_id=concerts")).json()) as { lists: { name: string }[] };
      expect(onlyConcerts.lists.map((l) => l.name)).toEqual(["Concert List"]);

      // Invalid space_id query param -> 400
      expect((await ui("GET", "/api/lists?space_id=INVALID SPACE!")).status).toBe(400);
      // Nonexistent space_id on create -> 404
      expect((await ui("POST", "/api/lists", { name: "Ghost", space_id: "nonexistent" })).status).toBe(404);
      // Unauthenticated request to /api/spaces -> 401
      expect((await call("GET", "/api/spaces")).status).toBe(401);

      // Cross-site CSRF write blocked on /api/spaces
      const jwt = await mintAccessJwt();
      const csrf = await call("POST", "/api/spaces", {
        headers: { "Cf-Access-Jwt-Assertion": jwt, "Sec-Fetch-Site": "cross-site" },
        body: { name: "CSRF Space" },
      });
      expect(csrf.status).toBe(403);

      // UI assets contain space switcher & collaborator modal and no innerHTML
      expect(INDEX_HTML).toContain('id="space-bar"');
      expect(INDEX_HTML).toContain(".space-pill");
      expect(INDEX_HTML).toContain(".modal-backdrop");
      expect(APP_JS).toContain("openManageSpaceModal");
      expect(APP_JS).toContain("openCreateSpaceModal");
      expect(APP_JS).not.toContain("innerHTML");
    } finally {
      mf.restore();
    }
  });
});
