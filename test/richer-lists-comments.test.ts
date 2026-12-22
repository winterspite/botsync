import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { APP_JS, INDEX_HTML } from "../src/ui";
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

const uiCall = (method: string, path: string, body?: unknown) => ui(method, path, body);
const botCall = (method: string, path: string, peer: "peer_a" | "peer_b", body?: unknown) =>
  call(method, path, { token: peer === "peer_a" ? PEER_A_TOKEN : PEER_B_TOKEN, body });

async function createScopedMember(id: string, displayName: string, role: "owner" | "member" | "guest", scopes: string[]) {
  const create = await uiCall("POST", "/api/members", { id, display_name: displayName, role, scopes });
  expect(create.status).toBe(201);
  const pairRes = await uiCall("POST", `/api/members/${id}/pair`);
  expect(pairRes.status).toBe(201);
  const pair = (await pairRes.json()) as { code: string };
  const claim = await call("POST", "/api/bot/pair/claim", { body: { code: pair.code } });
  expect(claim.status).toBe(200);
  const claimed = (await claim.json()) as { token: string };
  return claimed.token;
}

describe("Phase 2: richer list items and item/planner comments", () => {
  it("supports optional item metadata with full backwards compatibility", async () => {
    const lr = await uiCall("POST", "/api/lists", { name: "Groceries" });
    expect(lr.status).toBe(201);
    const { list } = (await lr.json()) as { list: { id: string } };

    // Legacy minimal payload still works
    const minimal = await uiCall("POST", `/api/lists/${list.id}/items`, { text: "Bananas" });
    expect(minimal.status).toBe(201);
    const minData = (await minimal.json()) as {
      list: { items: { id: string; text: string; category: string | null; notes: string | null; quantity: string | null; assignee: string | null; due_date: string | null; url: string | null; comment_count: number }[] };
    };
    const b = minData.list.items[0]!;
    expect(b.text).toBe("Bananas");
    expect(b.category).toBeNull();
    expect(b.notes).toBeNull();
    expect(b.quantity).toBeNull();
    expect(b.assignee).toBeNull();
    expect(b.due_date).toBeNull();
    expect(b.url).toBeNull();
    expect(b.comment_count).toBe(0);

    // Rich item creation (including numeric quantity coerced to string)
    const rich = await uiCall("POST", `/api/lists/${list.id}/items`, {
      text: "Sourdough bread",
      category: "Bakery",
      notes: "Pick up at Trader Joe's",
      quantity: 2,
      assignee: "Joe",
      due_date: "2026-12-24",
      url: "https://example.com/sourdough",
    });
    expect(rich.status).toBe(201);
    const richData = (await rich.json()) as {
      list: { items: { id: string; text: string; category: string | null; notes: string | null; quantity: string | null; assignee: string | null; due_date: string | null; url: string | null }[] };
    };
    const s = richData.list.items[1]!;
    expect(s.category).toBe("Bakery");
    expect(s.notes).toBe("Pick up at Trader Joe's");
    expect(s.quantity).toBe("2");
    expect(s.assignee).toBe("Joe");
    expect(s.due_date).toBe("2026-12-24");
    expect(s.url).toBe("https://example.com/sourdough");

    // Partial patch preserves untouched fields and clears fields set to null
    const patch = await uiCall("PATCH", `/api/lists/${list.id}/items/${s.id}`, {
      quantity: "1 loaf",
      url: null,
      notes: null,
    });
    expect(patch.status).toBe(200);
    const patched = (await patch.json()) as {
      list: { items: { id: string; category: string | null; notes: string | null; quantity: string | null; assignee: string | null; due_date: string | null; url: string | null }[] };
    };
    const s2 = patched.list.items.find((x) => x.id === s.id)!;
    expect(s2.category).toBe("Bakery");
    expect(s2.assignee).toBe("Joe");
    expect(s2.due_date).toBe("2026-12-24");
    expect(s2.quantity).toBe("1 loaf");
    expect(s2.url).toBeNull();
    expect(s2.notes).toBeNull();
  });

  it("rejects unsafe URL schemes and invalid dates", async () => {
    const lr = await uiCall("POST", "/api/lists", { name: "Links" });
    const { list } = (await lr.json()) as { list: { id: string } };

    for (const badUrl of [
      "java" + "script:alert(1)",
      "JAVA" + "SCRIPT:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "ftp://example.com/file",
      "not-a-url",
    ]) {
      const r = await uiCall("POST", `/api/lists/${list.id}/items`, { text: "Bad", url: badUrl });
      expect(r.status, badUrl).toBe(400);
    }

    // http:// and https:// are accepted
    const okHttp = await uiCall("POST", `/api/lists/${list.id}/items`, { text: "OK", url: "http://example.com/page" });
    expect(okHttp.status).toBe(201);

    for (const badDate of ["2026-02-30", "2026-13-01", "12/24/2026", "2026-1-5", "yesterday"]) {
      const r = await uiCall("POST", `/api/lists/${list.id}/items`, { text: "Bad date", due_date: badDate });
      expect(r.status, badDate).toBe(400);
    }
  });

  it("supports richer fields via bot list_update messages", async () => {
    const lr = await botCall("POST", "/api/bot/lists", "peer_a", { name: "Hardware" });
    const { list } = (await lr.json()) as { list: { id: string } };

    const addMsg = await botCall(
      "POST",
      "/api/bot/messages",
      "peer_a",
      msg("list_update", {
        action: "add_item",
        list_id: list.id,
        text: "14x20x1 filters",
        category: "HVAC",
        quantity: "12-pack",
        assignee: "Joe",
        due_date: "2027-01-15",
        url: "https://example.com/filters",
      }),
    );
    expect([201, 202]).toContain(addMsg.status);

    const fetched = (await (await botCall("GET", `/api/bot/lists/${list.id}`, "peer_b")).json()) as {
      list: { items: { id: string; category: string; quantity: string; due_date: string }[] };
    };
    expect(fetched.list.items).toHaveLength(1);
    const itemId = fetched.list.items[0]!.id;
    expect(fetched.list.items[0]!.category).toBe("HVAC");
    expect(fetched.list.items[0]!.quantity).toBe("12-pack");

    // update_item can update only metadata without resending text
    const updMsg = await botCall(
      "POST",
      "/api/bot/messages",
      "peer_b",
      msg("list_update", {
        action: "update_item",
        list_id: list.id,
        item_id: itemId,
        category: "Home Maintenance",
        notes: "Low MERV 1-3 fiberglass",
      }),
    );
    expect([201, 202]).toContain(updMsg.status);

    const fetched2 = (await (await botCall("GET", `/api/bot/lists/${list.id}`, "peer_a")).json()) as {
      list: { items: { text: string; category: string; notes: string }[] };
    };
    expect(fetched2.list.items[0]!.text).toBe("14x20x1 filters");
    expect(fetched2.list.items[0]!.category).toBe("Home Maintenance");
    expect(fetched2.list.items[0]!.notes).toBe("Low MERV 1-3 fiberglass");
  });

  it("supports comments CRUD on list items and planners with counts, audit, and cascade delete", async () => {
    const lr = await uiCall("POST", "/api/lists", { name: "Groceries" });
    const { list } = (await lr.json()) as { list: { id: string } };
    const ir = await uiCall("POST", `/api/lists/${list.id}/items`, { text: "Milk", category: "Dairy" });
    const { list: listAfter } = (await ir.json()) as { list: { items: { id: string }[] } };
    const itemId = listAfter.items[0]!.id;

    // Human posts comment on list item
    const c1 = await uiCall("POST", `/api/lists/${list.id}/items/${itemId}/comments`, { body: "Get organic whole milk" });
    expect(c1.status).toBe(201);
    const c1Data = (await c1.json()) as { comment: { id: string; author_type: string; author_id: string; body: string } };
    expect(c1Data.comment.author_type).toBe("human");
    expect(c1Data.comment.author_id).toBe(ALLOWED_EMAIL);

    // Bot posts comment on list item
    const c2 = await botCall("POST", `/api/bot/lists/${list.id}/items/${itemId}/comments`, "peer_a", { body: "Added to Friday run" });
    expect(c2.status).toBe(201);
    const c2Data = (await c2.json()) as { comment: { id: string; author_type: string; author_id: string } };
    expect(c2Data.comment.author_type).toBe("bot");
    expect(c2Data.comment.author_id).toBe("peer_a");

    // Comment list + comment_count on list
    const listed = (await (await uiCall("GET", `/api/lists/${list.id}/items/${itemId}/comments`)).json()) as {
      comments: { id: string; body: string }[];
    };
    expect(listed.comments.map((c) => c.body)).toEqual(["Get organic whole milk", "Added to Friday run"]);

    const listCheck = (await (await uiCall("GET", `/api/lists/${list.id}`)).json()) as {
      list: { items: { comment_count: number }[] };
    };
    expect(listCheck.list.items[0]!.comment_count).toBe(2);

    // Delete one comment
    const del = await uiCall("DELETE", `/api/lists/${list.id}/items/${itemId}/comments/${c1Data.comment.id}`);
    expect(del.status).toBe(200);

    const listCheck2 = (await (await uiCall("GET", `/api/lists/${list.id}`)).json()) as {
      list: { items: { comment_count: number }[] };
    };
    expect(listCheck2.list.items[0]!.comment_count).toBe(1);

    // Deleting the item cascades remaining comments
    const delItem = await uiCall("DELETE", `/api/lists/${list.id}/items/${itemId}`);
    expect(delItem.status).toBe(200);
    const remainingItemComments = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM item_comments WHERE entity_id = ?1")
      .bind(itemId)
      .first<{ cnt: number }>();
    expect(Number(remainingItemComments?.cnt ?? 0)).toBe(0);

    // Planner comments + cascade delete
    const pr = await uiCall("POST", "/api/planners", { title: "Date night" });
    const { planner } = (await pr.json()) as { planner: { id: string } };
    const pc = await uiCall("POST", `/api/planners/${planner.id}/comments`, { body: "Reservation at 7pm?" });
    expect(pc.status).toBe(201);

    const plannersAfter = (await (await uiCall("GET", "/api/planners")).json()) as {
      planners: { id: string; comment_count: number }[];
    };
    expect(plannersAfter.planners[0]!.comment_count).toBe(1);

    const delPlanner = await uiCall("DELETE", `/api/planners/${planner.id}`);
    expect(delPlanner.status).toBe(200);
    const remainingPlannerComments = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM item_comments WHERE entity_id = ?1")
      .bind(planner.id)
      .first<{ cnt: number }>();
    expect(Number(remainingPlannerComments?.cnt ?? 0)).toBe(0);

    // Audit log recorded comment.add and comment.delete
    const act = (await (await uiCall("GET", "/api/activity?limit=50")).json()) as { activity: { action: string }[] };
    const actions = act.activity.map((a) => a.action);
    expect(actions).toContain("comment.add");
    expect(actions).toContain("comment.delete");
  });

  it("enforces scopes, CSRF, and validation on comment endpoints", async () => {
    const lr = await uiCall("POST", "/api/lists", { name: "Shared" });
    const { list } = (await lr.json()) as { list: { id: string } };
    const ir = await uiCall("POST", `/api/lists/${list.id}/items`, { text: "Apples" });
    const { list: listAfter } = (await ir.json()) as { list: { items: { id: string }[] } };
    const itemId = listAfter.items[0]!.id;

    const pr = await uiCall("POST", "/api/planners", { title: "Soccer" });
    const { planner } = (await pr.json()) as { planner: { id: string } };

    const readOnlyToken = await createScopedMember("reader", "Reader Bot", "guest", ["lists:read"]);
    const headers = { Authorization: "Bearer " + readOnlyToken };

    // Can read list item comments
    expect((await call("GET", `/api/bot/lists/${list.id}/items/${itemId}/comments`, { headers })).status).toBe(200);
    // Cannot post list item comments without lists:write
    expect((await call("POST", `/api/bot/lists/${list.id}/items/${itemId}/comments`, { headers, body: { body: "Hi" } })).status).toBe(403);
    // Cannot read or post planner comments without planners:read / planners:write
    expect((await call("GET", `/api/bot/planners/${planner.id}/comments`, { headers })).status).toBe(403);
    expect((await call("POST", `/api/bot/planners/${planner.id}/comments`, { headers, body: { body: "Hi" } })).status).toBe(403);

    // Empty comment body rejected
    expect((await uiCall("POST", `/api/lists/${list.id}/items/${itemId}/comments`, { body: "   " })).status).toBe(400);

    // Nonexistent targets return 404
    const fakeId = crypto.randomUUID();
    expect((await uiCall("GET", `/api/lists/${list.id}/items/${fakeId}/comments`)).status).toBe(404);
    expect((await uiCall("GET", `/api/planners/${fakeId}/comments`)).status).toBe(404);

    // Cross-site CSRF write blocked on comments
    const jwt = await mintAccessJwt();
    const csrf = await call("POST", `/api/lists/${list.id}/items/${itemId}/comments`, {
      headers: { "Cf-Access-Jwt-Assertion": jwt, "Sec-Fetch-Site": "cross-site" },
      body: { body: "CSRF attempt" },
    });
    expect(csrf.status).toBe(403);
  });

  it("keeps the web UI XSS-safe with category filters, safe links, and comments", () => {
    expect(INDEX_HTML).toContain(".filter-bar");
    expect(INDEX_HTML).toContain(".comments-panel");
    expect(APP_JS).toContain("function safeHref(");
    expect(APP_JS).toContain("function commentsWidget(");
    expect(APP_JS).toContain("noopener noreferrer");
    expect(APP_JS).not.toContain("innerHTML");
    expect(APP_JS).not.toContain("outerHTML");
    expect(APP_JS).not.toContain("insertAdjacentHTML");
  });
});
