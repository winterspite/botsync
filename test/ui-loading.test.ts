import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { call, mockFetch, resetDb, ui } from "./helpers";

let restore: (() => void) | null = null;
beforeEach(async () => {
  await resetDb();
  restore = mockFetch(() => new Response(null, { status: 200 })).restore;
});
afterEach(() => {
  restore?.();
});

describe("UI script loading", () => {
  it("closes the /app.js script tag with a real <\/script> end tag", async () => {
    const html = await (await ui("GET", "/")).text();
    const start = html.indexOf('<script src="/app.js"');
    expect(start).toBeGreaterThan(-1);
    const rest = html.slice(start);
    // A backslash-escaped end tag (<\/script>) is not an end tag: the script element never
    // closes, /app.js never runs, and every tab stays on "Loading…".
    expect(rest).not.toContain("<\\/script>");
    expect(rest).toMatch(/^<script src="\/app\.js" defer><\/script>\s*<\/body>/);
    const endTags = html.match(/<\/script\s*>/gi) ?? [];
    const startTags = html.match(/<script[\s>]/gi) ?? [];
    expect(endTags.length).toBe(startTags.length);
  });

  it("shows an error banner with Retry instead of staying on Loading when an API call fails", async () => {
    const js = await (await ui("GET", "/app.js")).text();
    expect(js).toContain('role: "alert"');
    expect(js).toContain('"Retry"');
    expect(js).toContain("AbortController");
    expect(js).toContain("res.redirected");
    expect(js).toContain("application/json");
  });

  it("serves API responses as JSON so the UI content-type check passes", async () => {
    const res = await call("GET", "/api/bot/health");
    expect(res.headers.get("Content-Type")).toContain("application/json");
  });
});
