import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addDays, localDate, zonedTime } from "../src/household";
import { SKILL_TEMPLATE } from "../src/docs";
import { dispatchDue } from "../src/messages";
import { APP_JS, INDEX_HTML } from "../src/ui";
import worker from "../src/index";
import { PEER_A_TOKEN as A, PEER_B_TOKEN as B } from "./fixtures";
import { call, mockFetch, msg, resetDb, ui, type Captured } from "./helpers";

let hooks: ReturnType<typeof mockFetch>;
beforeEach(async () => {
  await resetDb();
  hooks = mockFetch(() => new Response(null, { status: 200 }));
});
afterEach(() => hooks.restore());

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const bot = async (token: string, method: string, path: string, body?: unknown, status?: number): Promise<Json> => {
  const res = await call(method, "/api/bot" + path, { token, body });
  const out = await res.json<Json>();
  if (status !== undefined) expect(res.status, JSON.stringify(out)).toBe(status);
  return out;
};
const human = async (method: string, path: string, body?: unknown, status?: number): Promise<Json> => {
  const res = await ui(method, "/api" + path, body);
  const out = await res.json<Json>();
  if (status !== undefined) expect(res.status, JSON.stringify(out)).toBe(status);
  return out;
};
const share = (id: string, calendar_visibility: string) => human("PUT", "/sharing-rules/" + id, { calendar_visibility }, 200);

/** Adds a paired member with the given scopes, and an explicit role in the household space. */
async function addBot(id: string, scopes: string[], household: "view" | "use" | "edit" | null = "edit"): Promise<string> {
  const created = await human("POST", "/members", { display_name: id, id, role: "member", scopes }, 201);
  const claimed = await call("POST", "/api/bot/pair/claim", { body: { code: created.code }, headers: { "CF-Connecting-IP": "198.51.100.7" } });
  const token = (await claimed.json<{ token: string }>()).token;
  if (household) await human("PUT", "/spaces/household/members/" + id, { role: household });
  return token;
}
async function space(id: string): Promise<void> {
  await human("POST", "/spaces", { name: id, id }, 201);
}
const plan = (p: Json, token = A) => bot(token, "POST", "/planners", p, 201).then((r) => r.planner as Json);
const D = "2030-03-04"; // a Monday
const at = (time: string, date = D) => date + "T" + time + ":00Z";

describe("time zones", () => {
  it("resolves wall-clock hours across daylight-saving changes", () => {
    expect(new Date(zonedTime("2030-01-15", 8, "America/New_York")).toISOString()).toBe("2030-01-15T13:00:00.000Z");
    expect(new Date(zonedTime("2030-07-15", 8, "America/New_York")).toISOString()).toBe("2030-07-15T12:00:00.000Z");
    // Clocks move on 2030-03-10 at 2 AM: midnight is still EST and 8 AM is already EDT.
    expect(new Date(zonedTime("2030-03-10", 0, "America/New_York")).toISOString()).toBe("2030-03-10T05:00:00.000Z");
    expect(new Date(zonedTime("2030-03-10", 8, "America/New_York")).toISOString()).toBe("2030-03-10T12:00:00.000Z");
    expect(new Date(zonedTime("2030-11-03", 8, "America/New_York")).toISOString()).toBe("2030-11-03T13:00:00.000Z");
    expect(localDate(Date.parse("2030-01-01T02:00:00Z"), "America/New_York")).toBe("2029-12-31");
    expect(addDays("2028-02-28", 2)).toBe("2028-03-01");
  });
});

describe("migration 0009", () => {
  it("fills owner from the notes convention only when one member matches", async () => {
    const sql = env.TEST_MIGRATIONS.find((m) => m.name.startsWith("0009"))?.queries.filter((q) => q.includes("UPDATE planners")) ?? [];
    expect(sql).toHaveLength(3);
    await addBot("robin", ["planners:read"]);
    const add = (id: string, notes: string | null) =>
      env.DB.prepare("INSERT INTO planners (id, title, notes, status, version, created_by, updated_by, created_at, updated_at) VALUES (?1, ?1, ?2, 'proposed', 1, 'x', 'x', 1, 1)").bind(id, notes).run();
    await add("joint", "Bring cake. Owner: Both");
    await add("open", "owner: TBD");
    await add("member", "Owner: Robin.\nGate 4");
    await add("stranger", "Owner: Robinson");
    await add("none", null);
    for (const q of sql) await env.DB.prepare(q).run();
    const rows = await env.DB.prepare("SELECT id, owner, notes FROM planners").all<{ id: string; owner: string | null; notes: string | null }>();
    expect(Object.fromEntries(rows.results.map((r) => [r.id, r.owner]))).toEqual({ joint: "both", open: "tbd", member: "robin", stranger: null, none: null });
    expect(rows.results.find((r) => r.id === "member")?.notes).toBe("Owner: Robin.\nGate 4");
  });
});

describe("planner owners, trips, and conflicts", () => {
  it("validates owners and keeps old clients working", async () => {
    expect(await plan({ title: "Old style" })).toMatchObject({ owner: null, parent_id: null, conflicts: [] });
    await bot(A, "POST", "/planners", { title: "x", owner: "stranger" }, 400);
    await bot(A, "POST", "/planners", { title: "x", owner: "'; DROP TABLE planners; --" }, 400);
    const p = await plan({ title: "Mine", owner: "peer_a" });
    expect((await bot(B, "PATCH", "/planners/" + p.id, { owner: "both" }, 200)).planner.owner).toBe("both");
    expect((await bot(A, "PATCH", "/planners/" + p.id, { owner: null }, 200)).planner.owner).toBe(null);
  });

  it("allows one level of nesting within a space and releases plans when the trip is deleted", async () => {
    await space("other");
    const trip = await plan({ title: "Beach", owner: "both" });
    const flight = await plan({ title: "Flight", parent_id: trip.id });
    await bot(A, "POST", "/planners", { title: "too deep", parent_id: flight.id }, 400);
    await bot(A, "PATCH", "/planners/" + trip.id, { parent_id: trip.id }, 400);
    const second = await plan({ title: "Ski" });
    await bot(A, "PATCH", "/planners/" + trip.id, { parent_id: second.id }, 400);
    await human("POST", "/planners", { title: "elsewhere", space_id: "other", parent_id: trip.id }, 400);
    await bot(A, "DELETE", "/planners/" + trip.id, undefined, 200);
    expect((await bot(A, "GET", "/planners/" + flight.id, undefined, 200)).planner.parent_id).toBe(null);
  });

  it("flags only real clashes", async () => {
    const base = await plan({ title: "Dentist", owner: "peer_a", starts_at: at("10:00"), ends_at: at("11:00") });
    const overlap = { starts_at: at("10:30"), ends_at: at("12:00") };
    const certainty = async (p: Json) => {
      const created = await plan(p);
      const found = (created.conflicts as Json[]).map((c) => c.certainty as string);
      await bot(A, "DELETE", "/planners/" + created.id, undefined, 200);
      return found;
    };
    expect(await certainty({ title: "same person", owner: "peer_a", ...overlap })).toEqual(["double_booked"]);
    expect(await certainty({ title: "nobody yet", ...overlap })).toEqual(["possible"]);
    expect(await certainty({ title: "tbd", owner: "tbd", ...overlap })).toEqual(["possible"]);
    expect(await certainty({ title: "someone else", owner: "peer_b", ...overlap })).toEqual([]);
    expect(await certainty({ title: "joint", owner: "both", ...overlap })).toEqual([]);
    expect(await certainty({ title: "cancelled", owner: "peer_a", status: "cancelled", ...overlap })).toEqual([]);
    expect(await certainty({ title: "inside", owner: "peer_a", parent_id: base.id, ...overlap })).toEqual([]);
    expect(await certainty({ title: "back to back", owner: "peer_a", starts_at: at("11:00") })).toEqual([]);
    expect(await certainty({ title: "other zone", owner: "peer_a", starts_at: D + "T05:30:00-05:00" })).toEqual(["double_booked"]);
  });

  it("reports a whole-trip clash once and ignores hotel stays inside a trip", async () => {
    const trip = await plan({ title: "Trip", owner: "peer_a", starts_at: at("08:00"), ends_at: at("20:00", "2030-03-06") });
    await plan({ title: "Hotel", parent_id: trip.id, starts_at: at("15:00"), ends_at: at("10:00", "2030-03-06") });
    await plan({ title: "Dinner", parent_id: trip.id, starts_at: at("19:00") });
    expect((await bot(A, "GET", "/week?from=" + D + "&tz=UTC", undefined, 200)).conflicts).toEqual([]);
    await plan({ title: "Meeting", owner: "peer_a", starts_at: at("19:00") });
    const week = await bot(A, "GET", "/week?from=" + D + "&tz=UTC", undefined, 200);
    expect(week.conflicts).toHaveLength(1);
    expect(week.counters).toMatchObject({ trips: 1, clashes: 1, upcoming: 2 });
    expect(week.trips[0].plans).toHaveLength(2);
  });

  it("carries owner through plan_update and propose_event messages", async () => {
    const ok = await call("POST", "/api/bot/messages", { token: A, body: msg("propose_event", { title: "Show", starts_at: at("19:00"), owner: "both" }) });
    expect(ok.status).toBe(201);
    expect((await bot(A, "GET", "/planners")).planners[0]).toMatchObject({ title: "Show", owner: "both", status: "proposed" });
    const bad = await call("POST", "/api/bot/messages", { token: A, body: msg("plan_update", { action: "create", title: "x", owner: "stranger" }) });
    expect(bad.status).toBe(400);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM messages").first<{ n: number }>())?.n).toBe(1);
  });
});

describe("availability and the week view", () => {
  const cell = (r: Json, id: string, day = 0) => r.days[day].members.find((m: Json) => m.member_id === id) as Json;

  it("computes busy, free, joint, and not_listed per Day and Eve", async () => {
    await plan({ title: "Work trip", owner: "peer_a", starts_at: at("09:00"), ends_at: at("12:00") });
    await plan({ title: "Party", owner: "both", starts_at: at("18:00"), ends_at: at("20:00", D) });
    const r = await bot(A, "GET", "/availability?days=2&tz=UTC&from=" + D, undefined, 200);
    expect(cell(r, "peer_a")).toMatchObject({ day: { status: "busy" }, eve: { status: "joint" } });
    expect(cell(r, "peer_b")).toMatchObject({ day: { status: "not_listed" }, eve: { status: "joint" } });
    expect(cell(r, "peer_a", 1)).toMatchObject({ day: { status: "free" }, eve: { status: "free" } });
    expect(r.free_slots.map((s: Json) => [s.date, s.part, s.confirmed])).toEqual([["2030-03-05", "day", false], ["2030-03-05", "eve", false]]);
    await bot(B, "POST", "/availability-blocks", { kind: "in_office", starts_at: at("08:00", "2030-03-05"), ends_at: at("17:00", "2030-03-05") }, 201);
    const after = await bot(A, "GET", "/availability?days=2&tz=UTC&from=" + D, undefined, 200);
    expect(after.free_slots.map((s: Json) => [s.part, s.confirmed])).toEqual([["eve", true]]);
  });

  it("places entries by the requested time zone", async () => {
    await plan({ title: "Late", owner: "peer_a", starts_at: "2030-03-05T00:00:00Z" });
    const r = await bot(A, "GET", "/availability?days=1&tz=America/New_York&from=" + D, undefined, 200);
    expect(cell(r, "peer_a").eve.status).toBe("busy");
  });

  it("masks other members' entries by sharing rule, for bots only", async () => {
    await plan({ title: "Therapy", owner: "peer_b", starts_at: at("09:00") }, B);
    const path = "/availability?days=1&tz=UTC&from=" + D;
    const masked = await bot(A, "GET", path, undefined, 200);
    expect(JSON.stringify(masked)).not.toContain("Therapy");
    expect(cell(masked, "peer_b").day).toMatchObject({ status: "busy", items: [{ title: "Busy", id: null, masked: true }] });
    expect(cell(await bot(B, "GET", path), "peer_b").day.items[0].title).toBe("Therapy");
    expect(cell(await human("GET", path), "peer_b").day.items[0].title).toBe("Therapy");
    await share("peer_b", "full");
    expect(cell(await bot(A, "GET", path), "peer_b").day.items[0].title).toBe("Therapy");
    await share("peer_b", "none");
    const hidden = cell(await bot(A, "GET", path), "peer_b");
    expect(hidden.day).toEqual({ status: "not_listed", items: [] });
    // Conflicts and the upcoming counter must not reveal the hidden plan either.
    const week = await bot(A, "GET", "/week?days=1&tz=UTC&from=" + D);
    expect(week.counters.upcoming).toBe(0);
  });

  it("only uses spaces the bot belongs to, and checks scope and parameters", async () => {
    await space("secret");
    await human("POST", "/planners", { title: "Hidden thing", owner: "both", space_id: "secret", starts_at: at("09:00") }, 201);
    await human("POST", "/meals", { title: "Hidden meal", space_id: "secret", date: D }, 201);
    await human("POST", "/requests", { title: "Hidden ask", space_id: "secret" }, 201);
    const outsider = await addBot("outsider", ["planners:read", "planners:write"]);
    const week = await bot(outsider, "GET", "/week?tz=UTC&from=" + D, undefined, 200);
    expect(JSON.stringify(week)).not.toContain("Hidden");
    expect(week.counters).toMatchObject({ upcoming: 0, open_requests: 0 });
    const noScope = await addBot("quiet", ["messages:read", "messages:send"]);
    for (const p of ["/week", "/availability", "/meals", "/meals/requests", "/meals/favourites", "/requests", "/availability-blocks"]) {
      expect((await call("GET", "/api/bot" + p)).status, p).toBe(401);
      expect((await call("GET", "/api" + p)).status, p).toBe(401);
      expect((await bot(noScope, "GET", p, undefined, 403)).error.code, p).toBe("insufficient_scope");
    }
    for (const q of ["days=0", "days=32", "days=x", "tz=Mars/Base", "tz=%27", "from=2030-02-30", "members=nobody", "members=%27", "extra=1"]) {
      await bot(A, "GET", "/availability?" + q, undefined, 400);
    }
    expect((await call("POST", "/api/bot/week", { token: A, body: {} })).status).toBe(405);
  });
});

describe("availability blocks", () => {
  const range = { starts_at: at("00:00"), ends_at: at("00:00", "2030-03-07") };
  it("clash with that member's plans, hide details from other bots, and never log the label", async () => {
    const b = (await bot(B, "POST", "/availability-blocks", { label: "Clinic visit", kind: "away", notes: "private", ...range }, 201)).block;
    expect(b).toMatchObject({ label: "Clinic visit", member_id: "peer_b", masked: false });
    expect((await bot(A, "GET", "/availability-blocks", undefined, 200)).blocks[0]).toMatchObject({ label: "Away", notes: null, masked: true });
    expect(await plan({ title: "Pickup", owner: "peer_b", starts_at: at("15:00") }, B)).toMatchObject({ conflicts: [{ source: "block", certainty: "double_booked" }] });
    expect(await plan({ title: "Party", owner: "both", starts_at: at("15:00") })).toMatchObject({ conflicts: [] });
    expect(JSON.stringify(await bot(A, "GET", "/activity"))).not.toContain("Clinic");
    await share("peer_b", "none");
    expect((await bot(A, "GET", "/availability-blocks")).blocks).toEqual([]);
    await bot(A, "GET", "/availability-blocks/" + b.id, undefined, 404);
  });

  it("can only be managed for yourself, with valid times", async () => {
    const plain = await addBot("plain", ["planners:read", "planners:write"], "use");
    const viewer = await addBot("viewer", ["planners:read", "planners:write"], "view");
    await bot(plain, "POST", "/availability-blocks", { member_id: "peer_a", ...range }, 403);
    await bot(viewer, "POST", "/availability-blocks", range, 403);
    const mine = (await bot(plain, "POST", "/availability-blocks", range, 201)).block;
    const theirs = (await human("POST", "/availability-blocks", { member_id: "peer_a", ...range }, 201)).block;
    await bot(plain, "PATCH", "/availability-blocks/" + theirs.id, { label: "x" }, 403);
    await bot(plain, "DELETE", "/availability-blocks/" + theirs.id, undefined, 403);
    await bot(plain, "PATCH", "/availability-blocks/" + mine.id, { ends_at: at("00:00", "2030-03-01") }, 400);
    await bot(plain, "POST", "/availability-blocks", { starts_at: at("10:00"), ends_at: at("10:00") }, 400);
    await human("POST", "/availability-blocks", range, 400);
    await human("POST", "/availability-blocks", { member_id: "stranger", ...range }, 400);
    await bot(plain, "DELETE", "/availability-blocks/" + mine.id, undefined, 200);
  });
});

describe("household requests", () => {
  it("notifies, answers once, and tells the asker", async () => {
    const r = await bot(A, "POST", "/requests", { title: "Tuesday pickup?", kind: "coverage", to_member: "peer_b" }, 201);
    expect(r.notified).toEqual(["peer_b"]);
    expect(JSON.parse((hooks.calls[0] as Captured).body)).toMatchObject({ type: "botsync.household_request", event: "created", request: { title: "Tuesday pickup?" } });
    expect((await bot(B, "GET", "/requests?for=me")).requests).toHaveLength(1);
    expect((await bot(A, "GET", "/requests?for=me")).requests).toHaveLength(0);
    expect((await bot(B, "GET", "/whoami")).open_request_count).toBe(1);
    await bot(A, "POST", "/requests/" + r.request.id + "/respond", { decision: "accepted" }, 403);
    await bot(B, "POST", "/requests/" + r.request.id + "/respond", { decision: "accepted", member_id: "peer_a" }, 403);
    const done = await bot(B, "POST", "/requests/" + r.request.id + "/respond", { decision: "accepted", note: "On it" }, 200);
    expect(done).toMatchObject({ notified: ["peer_a"], request: { status: "accepted", responded_by: "peer_b", response_note: "On it" } });
    await bot(B, "POST", "/requests/" + r.request.id + "/respond", { decision: "declined" }, 409);
    expect((await bot(A, "GET", "/planners")).planners).toEqual([]);
  });

  it("keeps an open-to-anyone request open until everyone passes", async () => {
    const c = await addBot("carol", ["planners:read", "planners:write"]);
    const id = (await bot(A, "POST", "/requests", { title: "Anyone free?", notify: false }, 201)).request.id as string;
    expect(hooks.calls).toHaveLength(0);
    expect((await bot(B, "POST", "/requests/" + id + "/respond", { decision: "declined", notify: false }, 200)).request.status).toBe("open");
    expect((await bot(B, "POST", "/requests/" + id + "/respond", { decision: "declined", notify: false }, 200)).request.declined_by).toEqual(["peer_b"]);
    expect((await bot(B, "GET", "/requests?for=me")).requests).toEqual([]);
    expect((await bot(c, "POST", "/requests/" + id + "/respond", { decision: "declined", notify: false }, 200)).request.status).toBe("declined");
  });

  it("does not let bots answer for others, impersonate, or reach other spaces", async () => {
    const c = await addBot("carol", ["planners:read", "planners:write"], "use");
    const id = (await bot(A, "POST", "/requests", { title: "For B", to_member: "peer_b" }, 201)).request.id as string;
    await bot(c, "POST", "/requests/" + id + "/respond", { decision: "accepted" }, 403);
    await bot(c, "DELETE", "/requests/" + id, undefined, 403);
    await bot(c, "POST", "/requests", { title: "x", from_member: "peer_a" }, 403);
    await bot(A, "POST", "/requests", { title: "x", to_member: "stranger" }, 400);
    await bot(A, "POST", "/requests", { title: "x", to_member: "peer_a" }, 400);
    await space("secret");
    const hidden = (await human("POST", "/requests", { title: "Hidden", space_id: "secret" }, 201)).request.id as string;
    await bot(c, "GET", "/requests/" + hidden, undefined, 403);
    await bot(c, "POST", "/requests/" + hidden + "/respond", { decision: "accepted" }, 403);
    await bot(c, "GET", "/requests?space_id=secret", undefined, 403);
    await bot(c, "POST", "/requests", { title: "x", space_id: "secret" }, 403);
    await bot(A, "DELETE", "/requests/" + id, undefined, 200);
  });
});

describe("meals", () => {
  it("plans requests and favourites, and sends ingredients to a grocery list without duplicates", async () => {
    const req = (await bot(B, "POST", "/meals/requests", { title: "Tacos" }, 201)).request;
    expect(req).toMatchObject({ requested_by: "peer_b", status: "open" });
    expect((await bot(A, "POST", "/meals/requests/" + req.id + "/schedule", { date: D, ingredients: ["Tortillas", "Limes"] }, 201)).request.status).toBe("scheduled");
    await bot(B, "POST", "/meals/requests/" + req.id + "/schedule", { date: D }, 409);
    const fav = (await bot(A, "POST", "/meals/favourites", { title: "Chili", ingredients: ["Beans", "limes"], tags: ["winter"] }, 201)).favourite;
    const meal = (await bot(A, "POST", "/meals/favourites/" + fav.id + "/schedule", { date: "2020-01-02" }, 201)).meal;
    expect(meal).toMatchObject({ title: "Chili", ingredients: ["Beans", "limes"], favourite_id: fav.id });
    expect((await bot(A, "GET", "/meals/favourites")).favourites[0].last_made_at).toBe("2020-01-02");
    await bot(A, "PATCH", "/meals/" + meal.id, { date: addDays(D, 1), assigned_to: "both" }, 200);

    const sent = await bot(A, "POST", "/meals/to-list", { from: D }, 200);
    expect(sent).toMatchObject({ list_name: "Groceries", added: ["Tortillas", "Limes", "Beans"], already_listed: [] });
    expect(await bot(A, "POST", "/meals/" + meal.id + "/to-list", {}, 200)).toMatchObject({ list_id: sent.list_id, added: [], already_listed: ["Beans", "limes"] });
    expect((await bot(A, "GET", "/meals?days=1&from=" + D)).meals).toHaveLength(1);
    expect((await human("GET", "/week?tz=UTC&from=" + D)).meals).toHaveLength(2);
  });

  it("enforces scopes, roles, spaces, and valid input", async () => {
    const reader = await addBot("reader", ["planners:read"], "edit");
    const viewer = await addBot("viewer", ["planners:read", "planners:write", "lists:write"], "view");
    const noLists = await addBot("nolists", ["planners:read", "planners:write"], "use");
    const user = await addBot("user", ["planners:read", "planners:write", "lists:write", "lists:read"], "use");
    const meal = (await bot(A, "POST", "/meals", { title: "Soup", date: D, ingredients: ["Leeks"] }, 201)).meal;
    await bot(reader, "POST", "/meals", { title: "x", date: D }, 403);
    await bot(viewer, "POST", "/meals", { title: "x", date: D }, 403);
    await bot(viewer, "PATCH", "/meals/" + meal.id, { title: "x" }, 403);
    await bot(noLists, "POST", "/meals/" + meal.id + "/to-list", {}, 403);
    expect((await bot(user, "POST", "/meals/" + meal.id + "/to-list", {}, 409)).error.code).toBe("no_grocery_list");
    await space("secret");
    const secret = (await human("POST", "/lists", { name: "Secret groceries", space_id: "secret" }, 201)).list;
    await bot(user, "POST", "/meals/" + meal.id + "/to-list", { list_id: secret.id }, 403);
    const other = (await human("POST", "/meals/favourites", { title: "Hidden", space_id: "secret" }, 201)).favourite;
    await bot(user, "POST", "/meals/favourites/" + other.id + "/schedule", { date: D }, 403);
    await bot(user, "DELETE", "/meals/favourites/" + other.id, undefined, 403);
    await bot(user, "POST", "/meals", { favourite_id: other.id, date: D }, 400);
    for (const bad of [{ title: "x", date: "2030-02-30" }, { date: D }, { title: "x", date: D, slot: "brunch" }, { title: "x", date: D, assigned_to: "stranger" }, { title: "x", date: D, extra: 1 }]) {
      await bot(A, "POST", "/meals", bad, 400);
    }
  });
});

describe("batch", () => {
  it("applies list and plan changes together", async () => {
    const list = (await bot(A, "POST", "/lists", { name: "Groceries" }, 201)).list;
    const first = await bot(A, "POST", "/lists/" + list.id + "/items", { text: "Milk" }, 201);
    expect(first.list.items[0].id).toBe(first.item_id);
    const r = await bot(A, "POST", "/batch", {
      operations: [
        { op: "item.create", list_id: list.id, text: "Eggs", category: "Dairy" },
        { op: "item.complete", list_id: list.id, item_id: first.item_id },
        { op: "planner.create", title: "Shop", owner: "peer_a", starts_at: at("10:00") },
      ],
    }, 200);
    expect(r.results).toHaveLength(3);
    const after = (await bot(A, "GET", "/lists/" + list.id)).list;
    expect(after.version).toBe(first.list.version + 2);
    expect(after.items.map((i: Json) => [i.text, i.checked])).toEqual([["Milk", true], ["Eggs", false]]);
    const planner = (await bot(A, "GET", "/planners")).planners[0];
    await bot(A, "POST", "/batch", { operations: [{ op: "planner.update", planner_id: planner.id, status: "confirmed" }, { op: "planner.delete", planner_id: planner.id }] }, 200);
    expect((await bot(A, "GET", "/planners")).planners).toEqual([]);
    expect((await human("POST", "/batch", { operations: [{ op: "item.delete", list_id: list.id, item_id: first.item_id }] }, 200)).applied).toBe(true);
  });

  it("changes nothing when any operation is not allowed", async () => {
    await space("secret");
    const mine = (await bot(A, "POST", "/lists", { name: "Mine" }, 201)).list;
    const secret = (await human("POST", "/lists", { name: "Secret", space_id: "secret" }, 201)).list;
    const secretItem = (await human("POST", "/lists/" + secret.id + "/items", { text: "Hidden" }, 201)).item_id;
    const user = await addBot("user", ["lists:read", "lists:write", "planners:read", "planners:write"], "use");
    const lists = await addBot("lists", ["lists:read", "lists:write"], "edit");
    const good = { op: "item.create", list_id: mine.id, text: "ok" };
    const codeOf = async (token: string, op: Json) => {
      const r = await bot(token, "POST", "/batch", { operations: [good, op] }, 409);
      expect(r.error.code).toBe("batch_rejected");
      expect(JSON.stringify(r)).not.toContain("Hidden");
      return (r.error.details.results as Json[])[1]?.error.code as string;
    };
    expect(await codeOf(user, { op: "item.create", list_id: secret.id, text: "x" })).toBe("space_access_denied");
    expect(await codeOf(user, { op: "item.delete", list_id: mine.id, item_id: secretItem })).toBe("not_found");
    expect(await codeOf(user, { op: "planner.create", title: "x" })).toBe("insufficient_space_role");
    expect(await codeOf(user, { op: "planner.create", title: "x", space_id: "secret" })).toBe("space_access_denied");
    expect(await codeOf(lists, { op: "planner.create", title: "x" })).toBe("insufficient_scope");
    expect(await codeOf(A, { op: "item.create", list_id: mine.id, text: "x", expected_version: 99 })).toBe("version_conflict");
    expect(await codeOf(A, { op: "planner.create", title: "x", owner: "stranger" })).toBe("invalid_request");
    expect((await bot(A, "GET", "/lists/" + mine.id)).list.items).toEqual([]);
    await bot(A, "POST", "/batch", { operations: [] }, 400);
    await bot(A, "POST", "/batch", { operations: Array.from({ length: 51 }, () => good) }, 400);
    await bot(A, "POST", "/batch", { operations: [{ op: "space.delete", id: "household" }] }, 400);
    expect((await call("POST", "/api/bot/batch", { body: { operations: [good] } })).status).toBe(401);
  });

  it("rolls everything back when a statement fails", async () => {
    // What the version guard relies on: any version other than the checked one becomes this error.
    await expect(env.DB.prepare("SELECT json('changed')").run()).rejects.toThrow(/malformed JSON/);
    await env.DB.prepare("CREATE TRIGGER fail_insert BEFORE INSERT ON planners WHEN NEW.title = 'boom' BEGIN SELECT RAISE(ABORT, 'malformed JSON'); END").run();
    try {
      const list = (await bot(A, "POST", "/lists", { name: "L" }, 201)).list;
      await bot(A, "POST", "/batch", { operations: [{ op: "item.create", list_id: list.id, text: "x" }, { op: "planner.create", title: "boom" }] }, 409);
      expect((await bot(A, "GET", "/lists/" + list.id)).list).toMatchObject({ items: [], version: list.version });
    } finally {
      await env.DB.prepare("DROP TRIGGER fail_insert").run();
    }
  });
});

describe("scheduled messages", () => {
  const HOUR = 3_600_000;
  const later = () => new Date(Date.now() + HOUR).toISOString();
  const send = (body: Json, status: number) => bot(A, "POST", "/messages", body, status);
  const due = (id: string) => env.DB.prepare("UPDATE messages SET deliver_at = ?2 WHERE id = ?1").bind(id, Date.now() - 1000).run();

  it("stay invisible to recipients until due, then are pushed once", async () => {
    const m = await send(msg("fyi", { text: "surprise" }, { deliver_at: later() }), 202);
    expect(m).toMatchObject({ scheduled: true });
    expect(hooks.calls).toHaveLength(0);
    expect((await bot(B, "GET", "/inbox?include_acked=1")).messages).toEqual([]);
    expect((await bot(B, "GET", "/whoami")).pending_inbox_count).toBe(0);
    expect((await bot(B, "GET", "/threads")).threads).toEqual([]);
    await bot(B, "GET", "/threads/" + m.thread_id, undefined, 404);
    await bot(B, "POST", "/inbox/" + m.id + "/ack", undefined, 404);
    expect((await bot(A, "GET", "/messages/scheduled", undefined, 200)).messages).toHaveLength(1);
    expect((await bot(B, "GET", "/messages/scheduled", undefined, 200)).messages).toEqual([]);
    expect(await dispatchDue(env)).toBe(0);

    await due(m.id);
    expect((await bot(B, "GET", "/inbox?thread_id=nothing-here")).messages).toEqual([]);
    const counts = await Promise.all([dispatchDue(env), dispatchDue(env)]);
    expect(counts[0] + counts[1]).toBeLessThanOrEqual(1);
    await expect.poll(() => hooks.calls.length).toBe(1);
    expect((hooks.calls[0] as Captured).body).toContain("surprise");
    expect((await bot(B, "GET", "/inbox")).messages).toHaveLength(1);
    expect((await bot(A, "GET", "/messages/scheduled")).messages).toEqual([]);
    await bot(A, "DELETE", "/messages/" + m.id, undefined, 409);
  });

  it("reach a recipient whose inbox cursor already moved past them", async () => {
    const m = await send(msg("fyi", { text: "later" }, { deliver_at: later() }), 202);
    await send(msg("fyi", { text: "one" }), 201);
    await send(msg("fyi", { text: "two" }), 201);
    const page = await bot(B, "GET", "/inbox?limit=1");
    expect(page.messages[0].payload.text).toBe("one");
    await due(m.id);
    await dispatchDue(env);
    const rest = await bot(B, "GET", "/inbox?cursor=" + page.next_cursor);
    expect(rest.messages.map((x: Json) => x.payload.text)).toEqual(["two", "later"]);
  });

  it("can be cancelled by the sender only", async () => {
    const m = await send(msg("fyi", { text: "oops" }, { deliver_at: later() }), 202);
    await bot(B, "DELETE", "/messages/" + m.id, undefined, 404);
    await bot(A, "DELETE", "/messages/" + m.id, undefined, 200);
    await due(m.id);
    expect(await dispatchDue(env)).toBe(0);
    await bot(A, "GET", "/messages/" + m.id, undefined, 404);
    expect((await env.DB.prepare("SELECT (SELECT COUNT(*) FROM threads) + (SELECT COUNT(*) FROM message_deliveries) AS n").first<{ n: number }>())?.n).toBe(0);
    const sent = await send(msg("fyi", { text: "now" }), 201);
    await bot(A, "DELETE", "/messages/" + sent.id, undefined, 409);
  });

  it("are limited to safe types, new threads, and one year, and keep idempotency", async () => {
    await send(msg("list_update", { action: "create_list", name: "x" }, { deliver_at: later() }), 400);
    await send(msg("fyi", { text: "x" }, { deliver_at: later(), thread_id: "t-1" }), 400);
    await send(msg("fyi", { text: "x" }, { deliver_at: new Date(Date.now() + 400 * 24 * HOUR).toISOString() }), 400);
    await send(msg("fyi", { text: "x" }, { deliver_at: "tomorrow" }), 400);
    expect(await send(msg("fyi", { text: "x" }, { deliver_at: new Date(Date.now() - HOUR).toISOString() }), 201)).toMatchObject({ scheduled: false });
    const body = msg("fyi", { text: "once" }, { deliver_at: later() });
    const m = await send(body, 202);
    expect(await send(body, 200)).toMatchObject({ id: m.id, duplicate: true });
    await send({ ...body, deliver_at: new Date(Date.now() + 2 * HOUR).toISOString() }, 409);
    await send(msg("fyi", { text: "early reply" }, { thread_id: m.thread_id }), 409);
  });

  it("hide proposals from Approvals until due", async () => {
    const m = await send(msg("action_proposal", { text: "Lock up" }, { deliver_at: later() }), 202);
    expect((await human("GET", "/approvals")).pending_count).toBe(0);
    await human("POST", "/approvals/action_proposal/" + m.id, { decision: "approved" }, 404);
    await due(m.id);
    expect((await human("GET", "/approvals")).pending_count).toBe(1);
  });

  it("are delivered by both cron triggers, and only the hourly one cleans up", async () => {
    const run = async (cron: string) => {
      const ctx = createExecutionContext();
      await worker.scheduled({ cron, scheduledTime: Date.now(), noRetry: () => undefined } as ScheduledController, env, ctx);
      await waitOnExecutionContext(ctx);
    };
    const stale = () => env.DB.prepare("SELECT COUNT(*) AS n FROM rate_limits WHERE window_start = 1").first<{ n: number }>();
    await env.DB.prepare("INSERT INTO rate_limits (actor, window_start, count) VALUES ('old', 1, 1)").run();
    const one = await send(msg("fyi", { text: "one" }, { deliver_at: later() }), 202);
    await due(one.id);
    await run("*/5 * * * *");
    expect(hooks.calls).toHaveLength(1);
    expect((await stale())?.n).toBe(1);
    const two = await send(msg("fyi", { text: "two" }, { deliver_at: later() }), 202);
    await due(two.id);
    await run("17 * * * *");
    expect(hooks.calls).toHaveLength(2);
    expect((await stale())?.n).toBe(0);
  });
});

describe("space presets", () => {
  it("are created by humans only, once, and share access only when asked", async () => {
    const presets = (await human("GET", "/space-presets", undefined, 200)).presets as Json[];
    expect(presets.map((p) => [p.name, p.created])).toEqual([["Trips", false], ["Try something new", false], ["Little wins", false], ["Home & shopping", false]]);
    const bare = await human("POST", "/space-presets/trips", {}, 201);
    expect(bare).toMatchObject({ space: { id: "trips" }, members: [] });
    await human("POST", "/space-presets/trips", {}, 409);
    await human("POST", "/space-presets/nope", {}, 404);
    const viewer = await addBot("viewer", ["lists:read"], "view");
    const shared = await human("POST", "/space-presets/home-shopping", { copy_household_access: true }, 201);
    expect(shared.members).toContainEqual({ member_id: "viewer", role: "view" });
    expect((await bot(viewer, "GET", "/lists?space_id=home-shopping", undefined, 200)).lists.map((l: Json) => l.name).sort()).toEqual(["Groceries", "Home projects"]);
    expect((await call("POST", "/api/bot/space-presets/little-wins", { token: A, body: {} })).status).toBe(404);
    expect((await call("POST", "/api/space-presets/little-wins", { token: A, body: {} })).status).toBe(401);
  });

  it("force-deletes household data with its space", async () => {
    await space("tmp");
    await human("POST", "/meals", { title: "Soup", date: D, space_id: "tmp" }, 201);
    await human("DELETE", "/spaces/tmp", undefined, 409);
    await human("DELETE", "/spaces/tmp?force=true", undefined, 200);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM meal_plans").first<{ n: number }>())?.n).toBe(0);
  });
});

describe("web UI and docs", () => {
  it("serves the new tabs without unsafe DOM APIs and documents every feature", () => {
    for (const t of ["week", "meals", "requests"]) expect(INDEX_HTML).toContain('data-tab="' + t + '"');
    expect(INDEX_HTML).not.toContain("__BOTSYNC_");
    for (const s of ["renderWeek", "renderFindTime", "renderMeals", "renderRequests", "renderPresetPicker", "/api/batch"]) expect(APP_JS).toContain(s);
    for (const s of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write"]) expect(APP_JS).not.toContain(s);
    for (const s of ["/week", "/availability", "/availability-blocks", "/requests", "/meals", "/batch", "deliver_at", "Share the shape, not the details", "source of truth"]) expect(SKILL_TEMPLATE).toContain(s);
  });
});
