import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOOK_B, HOOK_SECRET_B, PEER_A_TOKEN, PEER_B_TOKEN } from "./fixtures";
import { call, mockFetch, msg, resetDb, ui } from "./helpers";
import { hmacSha256Hex, parseWebhookAuth } from "../src/webhook";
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
  vi.restoreAllMocks();
});

/** peer_a sends an fyi; it is pushed to peer_b's webhook with peer_b's auth settings. */
async function sendWith(overrides: Record<string, unknown>) {
  const e = { ...env, ...overrides } as Env;
  const res = await worker.fetch(
    new Request("https://x.test/api/bot/messages", {
      method: "POST",
      headers: { Authorization: "Bearer " + PEER_A_TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify(msg("fyi", { text: "hello" })),
    }),
    e,
    createExecutionContext(),
  );
  return { res, text: await res.text() };
}

async function activityText() {
  const a = await call("GET", "/api/bot/activity", { token: PEER_B_TOKEN });
  const b = await call("GET", "/api/bot/activity", { token: PEER_A_TOKEN });
  return (await a.text()) + (await b.text());
}

function expectNoLeak(...texts: string[]) {
  for (const t of texts) {
    expect(t).not.toContain(HOOK_SECRET_B);
    expect(t).not.toContain("hooks.example");
  }
}

describe("webhook auth modes", () => {
  it("parseWebhookAuth defaults to hmac and rejects unknown modes", () => {
    expect(parseWebhookAuth(undefined)).toBe("hmac");
    expect(parseWebhookAuth("")).toBe("hmac");
    expect(parseWebhookAuth(" HMAC ")).toBe("hmac");
    expect(parseWebhookAuth("Stripe")).toBe("stripe");
    expect(parseWebhookAuth("bearer")).toBe("bearer");
    expect(parseWebhookAuth("basic")).toBeNull();
  });

  it.each([undefined, "hmac"])("hmac mode (%s) sends X-Hub-Signature-256 and nothing else", async (mode) => {
    const { res, text } = await sendWith({ PEER_B_WEBHOOK_AUTH: mode });
    expect(res.status).toBe(201);
    expect(calls).toHaveLength(1);
    const c = calls[0]!;
    const ts = c.headers.get("X-Botsync-Timestamp")!;
    const id = c.headers.get("X-Botsync-Message-Id")!;
    expect(c.headers.get("X-Hub-Signature-256")).toBe("sha256=" + (await hmacSha256Hex(HOOK_SECRET_B, ts + "." + id + "." + c.body)));
    expect(c.headers.has("X-Botsync-Signature")).toBe(false);
    expect(c.headers.has("Authorization")).toBe(false);
    expectNoLeak(text);
  });

  it("stripe mode sends X-Botsync-Signature t=...,v1=... verifiable with HMAC over '<t>.<body>'", async () => {
    const { res, text } = await sendWith({ PEER_B_WEBHOOK_AUTH: "stripe" });
    expect(res.status).toBe(201);
    const c = calls[0]!;
    expect(c.url).toBe(HOOK_B);
    const sig = c.headers.get("X-Botsync-Signature")!;
    const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(sig);
    expect(m).not.toBeNull();
    const [, t, v1] = m!;
    expect(t).toBe(c.headers.get("X-Botsync-Timestamp"));
    expect(c.headers.get("X-Botsync-Message-Id")).toBeTruthy();
    expect(v1).toBe(await hmacSha256Hex(HOOK_SECRET_B, t + "." + c.body));
    expect(v1).not.toBe(await hmacSha256Hex(HOOK_SECRET_B, t + ".tampered"));
    expect(c.headers.has("X-Hub-Signature-256")).toBe(false);
    expect(c.headers.has("Authorization")).toBe(false);
    expectNoLeak(text, sig);
  });

  it("bearer mode sends Authorization: Bearer <secret> and no signature headers", async () => {
    const { res, text } = await sendWith({ PEER_B_WEBHOOK_AUTH: "bearer" });
    expect(res.status).toBe(201);
    const c = calls[0]!;
    expect(c.url.startsWith("https://")).toBe(true);
    expect(c.headers.get("Authorization")).toBe("Bearer " + HOOK_SECRET_B);
    expect(c.headers.has("X-Hub-Signature-256")).toBe(false);
    expect(c.headers.has("X-Botsync-Signature")).toBe(false);
    expect(c.headers.get("X-Botsync-Message-Id")).toBeTruthy();
    expect(c.headers.get("X-Botsync-Timestamp")).toBeTruthy();
    expectNoLeak(text);
  });

  it("uses each peer's own auth mode", async () => {
    const e = { ...env, PEER_A_WEBHOOK_AUTH: "bearer", PEER_B_WEBHOOK_AUTH: "stripe" } as Env;
    await worker.fetch(
      new Request("https://x.test/api/bot/messages", {
        method: "POST",
        headers: { Authorization: "Bearer " + PEER_B_TOKEN, "Content-Type": "application/json" },
        body: JSON.stringify(msg("fyi", { text: "to a" })),
      }),
      e,
      createExecutionContext(),
    );
    expect(calls[0]!.headers.get("Authorization")).toMatch(/^Bearer /);
    expect(calls[0]!.headers.has("X-Botsync-Signature")).toBe(false);
  });

  it.each(["bearer", "stripe", "hmac"])("%s mode never pushes to a non-HTTPS webhook URL", async (mode) => {
    const { res, text } = await sendWith({ PEER_B_WEBHOOK_AUTH: mode, PEER_B_WEBHOOK_URL: "http://hooks.example.test/peer-b" });
    expect(res.status).toBe(202);
    expect(JSON.parse(text).delivery).toBe("inbox_only");
    expect(calls).toHaveLength(0);
  });

  it("invalid auth mode disables the webhook (inbox_only) without leaking anything", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { res, text } = await sendWith({ PEER_B_WEBHOOK_AUTH: "basic" });
    expect(res.status).toBe(202);
    expect(JSON.parse(text).delivery).toBe("inbox_only");
    expect(calls).toHaveLength(0);
    const logged = err.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(logged).toContain("configured webhook auth mode invalid");
    expectNoLeak(text, logged, await activityText());
    const who = await (await call("GET", "/api/bot/whoami", { token: PEER_B_TOKEN })).text();
    expectNoLeak(who);
  });

  it.each(["bearer", "stripe"])("%s mode without a secret disables the webhook", async (mode) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { res, text } = await sendWith({ PEER_B_WEBHOOK_AUTH: mode, PEER_B_WEBHOOK_SECRET: undefined });
    expect(res.status).toBe(202);
    expect(JSON.parse(text).delivery).toBe("inbox_only");
    expect(calls).toHaveLength(0);
  });

  it("failed bearer push falls back to inbox and records no URL or secret in bot_activity", async () => {
    restore?.();
    const m = mockFetch(() => new Response("no", { status: 401 }));
    restore = m.restore;
    calls = m.calls;
    const { res, text } = await sendWith({ PEER_B_WEBHOOK_AUTH: "bearer" });
    expect(res.status).toBe(202);
    expect(JSON.parse(text)).toMatchObject({ delivery: "failed", webhook_http_status: 401 });
    expectNoLeak(text, await activityText());
  });
});

describe("Bot Setup tab webhook documentation", () => {
  it("documents server-side webhook configuration, bearer/stripe modes and inbox fallback", async () => {
    const js = await (await ui("GET", "/app.js")).text();
    for (const s of [
      "Instant Webhooks (Server-Side)",
      "configured server-side as Cloudflare Worker secrets, not in this web UI",
      "PEER_A_WEBHOOK_URL",
      "PEER_A_WEBHOOK_SECRET",
      "PEER_A_WEBHOOK_AUTH",
      "PEER_B_WEBHOOK_AUTH",
      "SSRF",
      "Authorization: Bearer <key>",
      "set_sender_secret",
      "X-Botsync-Signature",
      "GET /api/bot/inbox",
      "automatic fallback",
    ]) {
      expect(js, s).toContain(s);
    }
  });
});
