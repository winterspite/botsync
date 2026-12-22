import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { SNAPSHOT_CSP } from "../src/snapshots";
import { APP_JS, INDEX_HTML } from "../src/ui";
import { sha256Hex } from "../src/util";
import { mintAccessJwt } from "./fixtures";
import { call, mockFetch, resetDb, ui } from "./helpers";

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

describe("Phase 4: Sharing Rules, Space-Scoped Polls, and Hardened Read-Only Snapshots", () => {
  beforeEach(async () => {
    await resetDb();
  });

  // -------------------------------------------------------------------------
  // 1. Per-member sharing rules
  // -------------------------------------------------------------------------
  describe("Per-member sharing rules", () => {
    it("supports human CRUD, defaults, audit logging, and strict owner vs non-owner bot isolation", async () => {
      const mf = mockFetch();
      try {
        const ownerBot = await createAndPairMember({
          id: "owner_bot",
          display_name: "Owner Bot",
          role: "owner",
        });
        const spouseBot = await createAndPairMember({
          id: "spouse_bot",
          display_name: "Spouse Bot",
          role: "member",
        });
        const guestBot = await createAndPairMember({
          id: "guest_bot",
          display_name: "Guest Bot",
          role: "guest",
        });

        // Initial GET returns safe defaults for active members
        const initRes = await ui("GET", "/api/sharing-rules");
        expect(initRes.status).toBe(200);
        const initBody = (await initRes.json()) as {
          rules: {
            member_id: string;
            calendar_visibility: string;
            require_confirm_before_share: boolean;
            is_default: boolean;
          }[];
        };
        const spouseDefault = initBody.rules.find((r) => r.member_id === "spouse_bot");
        expect(spouseDefault?.calendar_visibility).toBe("free_busy");
        expect(spouseDefault?.require_confirm_before_share).toBe(true);
        expect(spouseDefault?.is_default).toBe(true);

        // Update spouse_bot to full calendar visibility without confirm; guest_bot to none
        const putSpouse = await ui("PUT", "/api/sharing-rules/spouse_bot", {
          calendar_visibility: "full",
          require_confirm_before_share: false,
          allowed_topics: ["calendar", "groceries", "kids"],
          notes: "Spouse sees full schedule details",
        });
        expect(putSpouse.status).toBe(200);
        const spouseUpdated = (await putSpouse.json()) as {
          rule: { calendar_visibility: string; require_confirm_before_share: boolean; allowed_topics: string[]; is_default: boolean };
        };
        expect(spouseUpdated.rule.calendar_visibility).toBe("full");
        expect(spouseUpdated.rule.require_confirm_before_share).toBe(false);
        expect(spouseUpdated.rule.allowed_topics).toEqual(["calendar", "groceries", "kids"]);
        expect(spouseUpdated.rule.is_default).toBe(false);

        const putGuest = await ui("PUT", "/api/sharing-rules/guest_bot", {
          calendar_visibility: "none",
          require_confirm_before_share: true,
          allowed_topics: ["trip-logistics"],
        });
        expect(putGuest.status).toBe(200);

        // Non-owner bot reads ONLY its own rule
        const spouseRead = await call("GET", "/api/bot/sharing-rules", { token: spouseBot.token });
        expect(spouseRead.status).toBe(200);
        const spouseReadBody = (await spouseRead.json()) as { rule: { member_id: string; calendar_visibility: string }; rules?: unknown };
        expect(spouseReadBody.rule.member_id).toBe("spouse_bot");
        expect(spouseReadBody.rule.calendar_visibility).toBe("full");
        expect(spouseReadBody.rules).toBeUndefined();

        // Non-owner bot blocked (403) from reading another member's rule or all rules
        const spouseReadGuest = await call("GET", "/api/bot/sharing-rules?member_id=guest_bot", { token: spouseBot.token });
        expect(spouseReadGuest.status).toBe(403);
        const guestReadAll = await call("GET", "/api/bot/sharing-rules?all=1", { token: guestBot.token });
        expect(guestReadAll.status).toBe(403);

        // Owner bot can read all members' rules + query a specific member
        const ownerReadAll = await call("GET", "/api/bot/sharing-rules", { token: ownerBot.token });
        expect(ownerReadAll.status).toBe(200);
        const ownerBody = (await ownerReadAll.json()) as {
          rule: { member_id: string };
          rules: { member_id: string; calendar_visibility: string }[];
        };
        expect(ownerBody.rule.member_id).toBe("owner_bot");
        expect(ownerBody.rules.find((r) => r.member_id === "spouse_bot")?.calendar_visibility).toBe("full");
        expect(ownerBody.rules.find((r) => r.member_id === "guest_bot")?.calendar_visibility).toBe("none");

        const ownerReadGuest = await call("GET", "/api/bot/sharing-rules?member_id=guest_bot", { token: ownerBot.token });
        expect(ownerReadGuest.status).toBe(200);
        const ownerGuestBody = (await ownerReadGuest.json()) as { rule: { member_id: string; calendar_visibility: string } };
        expect(ownerGuestBody.rule.calendar_visibility).toBe("none");

        // Reset rule via DELETE
        const delRes = await ui("DELETE", "/api/sharing-rules/spouse_bot");
        expect(delRes.status).toBe(200);
        const delBody = (await delRes.json()) as { reset: boolean; rule: { calendar_visibility: string; is_default: boolean } };
        expect(delBody.reset).toBe(true);
        expect(delBody.rule.calendar_visibility).toBe("free_busy");
        expect(delBody.rule.is_default).toBe(true);

        // Audit log records sharing_rule.set and sharing_rule.reset
        const actRes = await ui("GET", "/api/activity?limit=20");
        const actBody = (await actRes.json()) as { activity: { action: string }[] };
        expect(actBody.activity.some((a) => a.action === "sharing_rule.set")).toBe(true);
        expect(actBody.activity.some((a) => a.action === "sharing_rule.reset")).toBe(true);
      } finally {
        mf.restore();
      }
    });

    it("enforces Access auth and CSRF protection on sharing-rules routes", async () => {
      const mf = mockFetch();
      try {
        const noAuth = await call("GET", "/api/sharing-rules");
        expect(noAuth.status).toBe(401);

        const jwt = await mintAccessJwt();
        const csrfRes = await call("PUT", "/api/sharing-rules/peer_a", {
          body: { calendar_visibility: "full" },
          headers: {
            "Cf-Access-Jwt-Assertion": jwt,
            "Sec-Fetch-Site": "cross-site",
          },
        });
        expect(csrfRes.status).toBe(403);
      } finally {
        mf.restore();
      }
    });
  });

  // -------------------------------------------------------------------------
  // 2. Space-scoped date & option polls
  // -------------------------------------------------------------------------
  describe("Space-scoped date & option polls", () => {
    it("supports single-select, multi-select, unvote, close, and convert winner to proposed Planner", async () => {
      const mf = mockFetch();
      try {
        const spRes = await ui("POST", "/api/spaces", { name: "Topsail", icon: "🏖️" });
        expect(spRes.status).toBe(201);

        const editor = await createAndPairMember({
          id: "editor_bot",
          display_name: "Editor Bot",
          role: "member",
          spaces: [{ space_id: "topsail", role: "edit" }],
        });

        // Create single-select date poll in topsail
        const createRes = await call("POST", "/api/bot/polls", {
          token: editor.token,
          body: {
            space_id: "topsail",
            title: "Beach Weekend",
            description: "Pick the best weekend",
            kind: "date",
            multi_select: false,
            options: [
              { label: "Jan 10–12", starts_at: "2027-01-10T15:00:00Z", ends_at: "2027-01-12T11:00:00Z" },
              { label: "Jan 17–19", starts_at: "2027-01-17T15:00:00Z", ends_at: "2027-01-19T11:00:00Z" },
            ],
          },
        });
        expect(createRes.status).toBe(201);
        const { poll } = (await createRes.json()) as {
          poll: { id: string; space_id: string; options: { id: string; label: string; vote_count: number }[] };
        };
        expect(poll.space_id).toBe("topsail");
        const opt1 = poll.options[0]!;
        const opt2 = poll.options[1]!;

        // Human votes opt1, then switches to opt2 (single-select replaces previous vote)
        const v1 = await ui("POST", "/api/polls/" + poll.id + "/vote", { option_id: opt1.id });
        expect(v1.status).toBe(200);
        const v2 = await ui("POST", "/api/polls/" + poll.id + "/vote", { option_id: opt2.id });
        expect(v2.status).toBe(200);
        const v2Body = (await v2.json()) as { poll: { options: { id: string; vote_count: number }[]; my_votes: string[] } };
        expect(v2Body.poll.options.find((o) => o.id === opt1.id)?.vote_count).toBe(0);
        expect(v2Body.poll.options.find((o) => o.id === opt2.id)?.vote_count).toBe(1);
        expect(v2Body.poll.my_votes).toEqual([opt2.id]);

        // Bot also votes opt2 -> opt2 now has 2 votes
        const bv = await call("POST", "/api/bot/polls/" + poll.id + "/vote", {
          token: editor.token,
          body: { option_id: opt2.id },
        });
        expect(bv.status).toBe(200);

        // Close poll -> winner is opt2
        const closeRes = await ui("POST", "/api/polls/" + poll.id + "/close", {});
        expect(closeRes.status).toBe(200);
        const closedBody = (await closeRes.json()) as { poll: { status: string; winning_option_id: string } };
        expect(closedBody.poll.status).toBe("closed");
        expect(closedBody.poll.winning_option_id).toBe(opt2.id);

        // Voting on closed poll returns 409 poll_closed
        const closedVote = await ui("POST", "/api/polls/" + poll.id + "/vote", { option_id: opt1.id });
        expect(closedVote.status).toBe(409);

        // Convert winning option to proposed Planner in topsail
        const convRes = await ui("POST", "/api/polls/" + poll.id + "/convert", { location: "Topsail House" });
        expect(convRes.status).toBe(201);
        const convBody = (await convRes.json()) as {
          poll: { planner_id: string };
          planner: { id: string; space_id: string; status: string; starts_at: string; ends_at: string; location: string };
        };
        expect(convBody.planner.space_id).toBe("topsail");
        expect(convBody.planner.status).toBe("proposed");
        expect(convBody.planner.starts_at).toBe("2027-01-17T15:00:00Z");
        expect(convBody.planner.ends_at).toBe("2027-01-19T11:00:00Z");
        expect(convBody.planner.location).toBe("Topsail House");
        expect(convBody.poll.planner_id).toBe(convBody.planner.id);

        // Second convert returns 409 already_converted
        const convAgain = await ui("POST", "/api/polls/" + poll.id + "/convert", {});
        expect(convAgain.status).toBe(409);

        // Multi-select poll allows voting multiple options and unvoting via DELETE
        const multiRes = await ui("POST", "/api/polls", {
          title: "Dinner spots",
          kind: "option",
          multi_select: true,
          options: [{ label: "Tacos" }, { label: "Sushi" }, { label: "Pizza" }],
        });
        expect(multiRes.status).toBe(201);
        const { poll: mp } = (await multiRes.json()) as { poll: { id: string; options: { id: string }[] } };
        await ui("POST", "/api/polls/" + mp.id + "/vote", { option_id: mp.options[0]!.id });
        const mv2 = await ui("POST", "/api/polls/" + mp.id + "/vote", { option_id: mp.options[1]!.id });
        const mv2Body = (await mv2.json()) as { poll: { my_votes: string[]; total_votes: number } };
        expect(mv2Body.poll.my_votes).toHaveLength(2);
        expect(mv2Body.poll.total_votes).toBe(2);

        const unvote = await ui("DELETE", "/api/polls/" + mp.id + "/vote/" + mp.options[0]!.id);
        expect(unvote.status).toBe(200);
        const unvoteBody = (await unvote.json()) as { poll: { my_votes: string[]; total_votes: number } };
        expect(unvoteBody.poll.my_votes).toEqual([mp.options[1]!.id]);
        expect(unvoteBody.poll.total_votes).toBe(1);
      } finally {
        mf.restore();
      }
    });

    it("enforces cross-space isolation, view/use/edit roles, and token scopes on polls", async () => {
      const mf = mockFetch();
      try {
        await ui("POST", "/api/spaces", { name: "Secret Trip" });

        // Poll in household + poll in secret-trip
        const hhPollRes = await ui("POST", "/api/polls", {
          space_id: "household",
          title: "Household Poll",
          kind: "option",
          options: [{ label: "A" }, { label: "B" }],
        });
        const hhPoll = ((await hhPollRes.json()) as { poll: { id: string; options: { id: string }[] } }).poll;

        const tripPollRes = await ui("POST", "/api/polls", {
          space_id: "secret-trip",
          title: "Trip Poll",
          kind: "option",
          options: [{ label: "X" }, { label: "Y" }],
        });
        const tripPoll = ((await tripPollRes.json()) as { poll: { id: string; options: { id: string }[] } }).poll;

        const viewer = await createAndPairMember({
          id: "viewer_bot",
          display_name: "Viewer",
          role: "member",
          spaces: [{ space_id: "secret-trip", role: "view" }],
        });
        const user = await createAndPairMember({
          id: "user_bot",
          display_name: "User",
          role: "member",
          spaces: [{ space_id: "secret-trip", role: "use" }],
        });
        const noScopeBot = await createAndPairMember({
          id: "noscope_bot",
          display_name: "Lists Only",
          role: "guest",
          scopes: ["lists:read"],
          spaces: [{ space_id: "secret-trip", role: "edit" }],
        });

        // Viewer sees only secret-trip polls, gets 403 space_access_denied on household
        const listViewer = await call("GET", "/api/bot/polls", { token: viewer.token });
        expect(listViewer.status).toBe(200);
        const listViewerBody = (await listViewer.json()) as { polls: { id: string }[] };
        expect(listViewerBody.polls.map((p) => p.id)).toEqual([tripPoll.id]);

        const denyCross = await call("GET", "/api/bot/polls/" + hhPoll.id, { token: viewer.token });
        expect(denyCross.status).toBe(403);
        const denyCrossQuery = await call("GET", "/api/bot/polls?space_id=household", { token: viewer.token });
        expect(denyCrossQuery.status).toBe(403);

        // Viewer cannot vote (needs 'use') or create (needs 'edit')
        const viewerVote = await call("POST", "/api/bot/polls/" + tripPoll.id + "/vote", {
          token: viewer.token,
          body: { option_id: tripPoll.options[0]!.id },
        });
        expect(viewerVote.status).toBe(403);

        // User ('use') CAN vote, but CANNOT create, close, convert, or delete
        const userVote = await call("POST", "/api/bot/polls/" + tripPoll.id + "/vote", {
          token: user.token,
          body: { option_id: tripPoll.options[0]!.id },
        });
        expect(userVote.status).toBe(200);

        const userCreate = await call("POST", "/api/bot/polls", {
          token: user.token,
          body: { space_id: "secret-trip", title: "Nope", kind: "option", options: [{ label: "1" }, { label: "2" }] },
        });
        expect(userCreate.status).toBe(403);

        const userClose = await call("POST", "/api/bot/polls/" + tripPoll.id + "/close", { token: user.token, body: {} });
        expect(userClose.status).toBe(403);

        const userDelete = await call("DELETE", "/api/bot/polls/" + tripPoll.id, { token: user.token });
        expect(userDelete.status).toBe(403);

        // Token scope enforcement: bot without planners:read gets 403 insufficient_scope even with edit role
        const scopeDeny = await call("GET", "/api/bot/polls", { token: noScopeBot.token });
        expect(scopeDeny.status).toBe(403);
      } finally {
        mf.restore();
      }
    });
  });

  // -------------------------------------------------------------------------
  // 3. Hardened read-only snapshot share links
  // -------------------------------------------------------------------------
  describe("Hardened read-only snapshot share links", () => {
    it("stores only SHA-256 token_hash, blocks bots, sanitizes payload, freezes data until sync, and escapes XSS", async () => {
      const mf = mockFetch();
      try {
        const spCreate = await ui("POST", "/api/spaces", { name: "Beach <script>alert(1)</script> House", description: 'Guest & "Family" info', icon: "🏖️" });
        expect(spCreate.status).toBe(201);
        const spaceId = ((await spCreate.json()) as { space: { id: string } }).space.id;

        // Add private data in 'household' (must NEVER appear in beach snapshot)
        const hhListRes = await ui("POST", "/api/lists", { name: "Private Household Secrets", space_id: "household" });
        const hhListId = ((await hhListRes.json()) as { list: { id: string } }).list.id;
        await ui("POST", "/api/lists/" + hhListId + "/items", { text: "TOP_SECRET_HOUSEHOLD_ITEM" });

        // Add list, item (with assignee email, comment, XSS payload, safe URL), planner, and tracker in beach space
        const listRes = await ui("POST", "/api/lists", { name: "Packing <img src=x onerror=alert(2)>", space_id: spaceId });
        const listId = ((await listRes.json()) as { list: { id: string } }).list.id;
        const itemRes = await ui("POST", "/api/lists/" + listId + "/items", {
          text: "Sunscreen <b>SPF 50</b>",
          category: "Beach Gear",
          notes: "Check expiry <script>evil()</script>",
          quantity: "2",
          assignee: "private.person@example.com",
          due_date: "2027-06-01",
          url: "https://example.com/sunscreen?a=1&b=2",
        });
        const itemBody = (await itemRes.json()) as { item?: { id: string }; list?: { items: { id: string }[] } };
        const itemId = itemBody.item?.id ?? itemBody.list?.items[0]?.id;
        expect(itemId).toBeTruthy();
        await ui("POST", "/api/lists/" + listId + "/items/" + itemId + "/comments", {
          body: "PRIVATE_COMMENT_MUST_NOT_LEAK",
        });

        await ui("POST", "/api/planners", {
          space_id: spaceId,
          title: "Check-in",
          notes: "PRIVATE_DOOR_CODE_9999",
          starts_at: "2027-06-05T15:00:00Z",
          location: "123 Ocean Ave",
          status: "confirmed",
        });

        const trRes = await ui("POST", "/api/trackers", { space_id: spaceId, name: "Beach Days", unit: "days", target: 10 });
        const trId = ((await trRes.json()) as { tracker: { id: string } }).tracker.id;
        await ui("POST", "/api/trackers/" + trId + "/entries", { value: 3, note: "PRIVATE_ENTRY_NOTE" });

        // Bots are blocked from managing snapshots
        const ownerBot = await createAndPairMember({ id: "owner_snap", display_name: "Owner", role: "owner" });
        const botSnapList = await call("GET", "/api/bot/spaces/" + spaceId + "/snapshots", { token: ownerBot.token });
        expect(botSnapList.status).toBe(403);
        const botSnapCreate = await call("POST", "/api/bot/spaces/" + spaceId + "/snapshots", {
          token: ownerBot.token,
          body: { label: "Bot attempt" },
        });
        expect(botSnapCreate.status).toBe(403);

        // Human creates snapshot
        const createRes = await ui("POST", "/api/spaces/" + spaceId + "/snapshots", {
          label: "Guest Guide",
          include_lists: true,
          include_planners: true,
          include_trackers: true,
          expires_in_days: 7,
        });
        expect(createRes.status).toBe(201);
        const created = (await createRes.json()) as {
          snapshot: { id: string; status: string; token_hash?: string; snapshot_json?: string };
          token: string;
          url: string;
          warning: string;
        };
        expect(created.token.length).toBeGreaterThanOrEqual(40);
        expect(created.url).toContain("/s/" + created.token);
        expect(created.warning).toBeTruthy();
        expect(created.snapshot.token_hash).toBeUndefined();
        expect(created.snapshot.snapshot_json).toBeUndefined();

        // Verify D1 stores ONLY SHA-256 hash, NEVER plaintext token
        const dbRow = await env.DB.prepare("SELECT token_hash, snapshot_json FROM space_snapshots WHERE id = ?1")
          .bind(created.snapshot.id)
          .first<{ token_hash: string; snapshot_json: string }>();
        expect(dbRow?.token_hash).toBe(await sha256Hex(created.token));
        expect(dbRow?.token_hash).not.toBe(created.token);
        expect(dbRow?.snapshot_json).not.toContain(created.token);

        // GET /api/spaces/:id/snapshots returns metadata ONLY (no token, no token_hash)
        const listSnaps = await ui("GET", "/api/spaces/" + spaceId + "/snapshots");
        expect(listSnaps.status).toBe(200);
        const listSnapsText = await listSnaps.text();
        expect(listSnapsText).not.toContain(created.token);
        expect(listSnapsText).not.toContain(dbRow!.token_hash);

        // Add a brand-new item AFTER snapshot creation — must NOT appear until explicit sync!
        await ui("POST", "/api/lists/" + listId + "/items", { text: "ADDED_AFTER_FREEZE" });

        // Fetch public GET /s/:token (no auth header!)
        const pubRes = await call("GET", "/s/" + created.token, {
          headers: { "CF-Connecting-IP": "198.51.100.10" },
        });
        expect(pubRes.status).toBe(200);
        expect(pubRes.headers.get("Content-Security-Policy")).toBe(SNAPSHOT_CSP);
        expect(pubRes.headers.get("X-Robots-Tag")).toBe("noindex, nofollow, noarchive");
        expect(pubRes.headers.get("Referrer-Policy")).toBe("no-referrer");
        expect(pubRes.headers.get("Cache-Control")).toBe("no-store");
        expect(pubRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
        expect(pubRes.headers.get("X-Frame-Options")).toBe("DENY");

        const html = await pubRes.text();
        // Sanitized content present
        expect(html).toContain("Guest Guide");
        expect(html).toContain("Beach Gear");
        expect(html).toContain("Check-in");
        expect(html).toContain("123 Ocean Ave");
        expect(html).toContain("Beach Days");
        expect(html).toContain("https://example.com/sunscreen?a=1&amp;b=2");

        // XSS strictly escaped — zero raw <script> or <img onerror>
        expect(html).not.toContain("<script>");
        expect(html).not.toContain("<img src=x");
        expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
        expect(html).toContain("&lt;img src=x onerror=alert(2)&gt;");

        // Private / out-of-scope / post-freeze data strictly absent
        expect(html).not.toContain("TOP_SECRET_HOUSEHOLD_ITEM");
        expect(html).not.toContain("Private Household Secrets");
        expect(html).not.toContain("private.person@example.com");
        expect(html).not.toContain("PRIVATE_COMMENT_MUST_NOT_LEAK");
        expect(html).not.toContain("PRIVATE_DOOR_CODE_9999");
        expect(html).not.toContain("PRIVATE_ENTRY_NOTE");
        expect(html).not.toContain("ADDED_AFTER_FREEZE");

        // Explicit Sync refreshes frozen snapshot
        const syncRes = await ui("POST", "/api/spaces/" + spaceId + "/snapshots/" + created.snapshot.id + "/sync");
        expect(syncRes.status).toBe(200);

        const pubAfterSync = await call("GET", "/s/" + created.token, {
          headers: { "CF-Connecting-IP": "198.51.100.10" },
        });
        expect(pubAfterSync.status).toBe(200);
        expect(await pubAfterSync.text()).toContain("ADDED_AFTER_FREEZE");

        // Revoke invalidates immediately, clears snapshot_json, blocks future sync, and returns uniform 404
        const revRes = await ui("DELETE", "/api/spaces/" + spaceId + "/snapshots/" + created.snapshot.id);
        expect(revRes.status).toBe(200);

        const afterRevokeRow = await env.DB.prepare("SELECT snapshot_json, revoked_at FROM space_snapshots WHERE id = ?1")
          .bind(created.snapshot.id)
          .first<{ snapshot_json: string; revoked_at: number | null }>();
        expect(afterRevokeRow?.revoked_at).not.toBeNull();
        expect(afterRevokeRow?.snapshot_json).toBe("{}");

        const syncRevoked = await ui("POST", "/api/spaces/" + spaceId + "/snapshots/" + created.snapshot.id + "/sync");
        expect(syncRevoked.status).toBe(409);

        const revokedGet = await call("GET", "/s/" + created.token, {
          headers: { "CF-Connecting-IP": "198.51.100.10" },
        });
        const invalidGet = await call("GET", "/s/" + "a".repeat(43), {
          headers: { "CF-Connecting-IP": "198.51.100.10" },
        });
        const malformedGet = await call("GET", "/s/short", {
          headers: { "CF-Connecting-IP": "198.51.100.10" },
        });
        expect(revokedGet.status).toBe(404);
        expect(invalidGet.status).toBe(404);
        expect(malformedGet.status).toBe(404);
        // Uniform 404 body prevents token state enumeration
        const revokedBody = await revokedGet.text();
        expect(revokedBody).toBe(await invalidGet.text());
        expect(revokedBody).toBe(await malformedGet.text());
        expect(revokedGet.headers.get("Content-Security-Policy")).toBe(SNAPSHOT_CSP);
        expect(revokedGet.headers.get("X-Robots-Tag")).toBe("noindex, nofollow, noarchive");
      } finally {
        mf.restore();
      }
    });

    it("returns uniform 404 for expired snapshots, enforces per-IP rate limiting, and blocks CSRF/unauth management", async () => {
      const mf = mockFetch();
      try {
        const createRes = await ui("POST", "/api/spaces/household/snapshots", {
          label: "Short-lived",
          include_lists: true,
          include_planners: false,
          include_trackers: false,
          expires_in_days: 1,
        });
        expect(createRes.status).toBe(201);
        const { snapshot, token } = (await createRes.json()) as { snapshot: { id: string }; token: string };

        // Expire the snapshot in D1
        await env.DB.prepare("UPDATE space_snapshots SET expires_at = ?2 WHERE id = ?1")
          .bind(snapshot.id, Date.now() - 1000)
          .run();

        const expGet = await call("GET", "/s/" + token, {
          headers: { "CF-Connecting-IP": "198.51.100.20" },
        });
        expect(expGet.status).toBe(404);

        // Per-IP rate limit triggers 429 after 30 requests in a minute
        let hit429 = false;
        for (let i = 0; i < 32; i += 1) {
          const r = await call("GET", "/s/" + "z".repeat(43), {
            headers: { "CF-Connecting-IP": "203.0.113.55" },
          });
          if (r.status === 429) {
            expect(r.headers.get("Retry-After")).toBeTruthy();
            expect(r.headers.get("Content-Security-Policy")).toBe(SNAPSHOT_CSP);
            hit429 = true;
            break;
          }
        }
        expect(hit429).toBe(true);

        // Unauthenticated & CSRF checks on snapshot management
        const noAuth = await call("GET", "/api/spaces/household/snapshots");
        expect(noAuth.status).toBe(401);

        const jwt = await mintAccessJwt();
        const csrfCreate = await call("POST", "/api/spaces/household/snapshots", {
          body: { label: "Evil" },
          headers: {
            "Cf-Access-Jwt-Assertion": jwt,
            "Sec-Fetch-Site": "cross-site",
          },
        });
        expect(csrfCreate.status).toBe(403);
      } finally {
        mf.restore();
      }
    });
  });

  // -------------------------------------------------------------------------
  // 4. UI bundle wiring checks
  // -------------------------------------------------------------------------
  describe("Web UI wiring", () => {
    it("exposes Polls tab, Sharing Rules panel, and Snapshot Share Links controls in UI bundle", () => {
      expect(INDEX_HTML).toContain('data-tab="polls"');
      expect(APP_JS).toContain("renderPolls");
      expect(APP_JS).toContain("/api/sharing-rules");
      expect(APP_JS).toContain("Per-Member Sharing Rules");
      expect(APP_JS).toContain("Read-only Snapshot Share Links");
      expect(APP_JS).toContain("/snapshots");
      expect(APP_JS).toContain("Access Bypass policy for /s/*");
    });
  });
});
