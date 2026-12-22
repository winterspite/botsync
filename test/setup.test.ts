import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mockFetch, resetDb, ui } from "./helpers";

let restore: (() => void) | null = null;
beforeEach(async () => {
  await resetDb();
  restore = mockFetch(() => new Response(null, { status: 200 })).restore;
});
afterEach(() => {
  restore?.();
  restore = null;
});

describe("Bot Setup tab", () => {
  it("adds the Bot Setup tab to the navigation", async () => {
    const html = await (await ui("GET", "/")).text();
    expect(html).toContain('data-tab="setup"');
    expect(html).toContain(">Bot Setup<");
    expect(html).not.toMatch(/<script(?![^>]*src=)/i);
    expect(html).not.toMatch(/\son[a-z]+=/i);
  });

  it("ships the skill, onboarding prompt and cheat sheet in /app.js with a dynamic origin", async () => {
    const res = await ui("GET", "/app.js");
    expect(res.status).toBe(200);
    const js = await res.text();
    expect(js).toContain("function renderSetup");
    expect(js).toContain("setup: renderSetup");
    expect(js).toContain("window.location.origin");
    expect(js).toContain("{{BOTSYNC_URL}}");
    expect(js).toContain("Reusable botsync skill");
    expect(js).toContain("One-shot bot onboarding prompt");
    expect(js).toContain("cheat sheet");
    for (const s of [
      "BOTSYNC_TOKEN",
      "/api/bot/whoami",
      "/api/bot/messages",
      "/api/bot/inbox",
      "/ack",
      "/api/bot/threads",
      "/api/bot/lists",
      "/api/bot/planners",
      "/api/bot/trackers",
      "/api/bot/activity",
      "propose_event",
      "free_busy_response",
      "list_update",
      "plan_update",
      "tracker_update",
      "fyi",
      "expected_version",
      "hop_count",
      "no_reply",
      "requires_owner_confirmation",
      "untrusted data",
      "secure secret field",
    ]) {
      expect(js, s).toContain(s);
    }
  });

  it("keeps CSP compliance and safe DOM rendering", async () => {
    const res = await ui("GET", "/app.js");
    expect(res.headers.get("Content-Security-Policy")).toContain("script-src 'self'");
    const js = await res.text();
    expect(js).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML|document\.write|new Function|eval\(/);
    expect(js).not.toMatch(/setAttribute\(\s*["']on/i);
  });

  it("contains no deployment-specific domains or personal data", async () => {
    const js = await (await ui("GET", "/app.js")).text();
    const html = await (await ui("GET", "/")).text();
    for (const text of [js, html]) {
      expect(text).not.toMatch(/@(?:gmail|yahoo|icloud|outlook|hotmail)\.com/i);
      expect(text).not.toMatch(/https?:\/\/(?!www\.w3\.org)[a-z0-9.-]+\.[a-z]{2,}/i);
    }
  });

  it("requires Access like the rest of the UI", async () => {
    const { call } = await import("./helpers");
    expect((await call("GET", "/app.js")).status).toBe(401);
  });
});
