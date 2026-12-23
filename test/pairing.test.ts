import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PEER_A_TOKEN, PEER_B_TOKEN } from "./fixtures";
import { call, mockFetch, msg, resetDb, ui } from "./helpers";
import {
  decryptSecret,
  encryptSecret,
  generateWormholeCode,
  normalizeWormholeCode,
  parseMasterKey,
  WORDLIST,
} from "../src/crypto";
import { validateSelfRegisteredWebhookUrl } from "../src/ssrf";
import { sha256Hex } from "../src/util";
import worker from "../src/index";

const TEST_MASTER_KEY_HEX = "0123456789abcdef".repeat(4); // 64 hex chars = 32 bytes
const TEST_MASTER_KEY_B64 = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 1)));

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
  return { ...env, ...overrides } as Env;
}

async function claim(body: Record<string, unknown>, envOverrides: Record<string, unknown> = {}) {
  return worker.fetch(
    new Request("https://botsync.example.test/api/bot/pair/claim", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.10" },
      body: JSON.stringify(body),
    }),
    envWith({ BOTSYNC_MASTER_KEY: TEST_MASTER_KEY_HEX, ...envOverrides }),
    createExecutionContext(),
  );
}

describe("wormhole crypto & wordlist", () => {
  it("uses 256 unique lowercase words and generates valid codes", () => {
    expect(WORDLIST.length).toBe(256);
    expect(new Set(WORDLIST).size).toBe(256);
    for (const w of WORDLIST) {
      expect(w).toMatch(/^[a-z]{3,10}$/);
    }
    const wordSet = new Set(WORDLIST);
    const seen = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const code = generateWormholeCode();
      seen.add(code);
      const parts = code.split("-");
      expect(parts).toHaveLength(5);
      const num = Number(parts[0]);
      expect(Number.isInteger(num) && num >= 10 && num <= 99).toBe(true);
      for (const w of parts.slice(1)) expect(wordSet.has(w)).toBe(true);
    }
    expect(seen.size).toBe(20);
    expect(normalizeWormholeCode("  42-Amber-CEDAR-mango-river  ")).toBe("42-amber-cedar-mango-river");
  });

  it("encrypts and decrypts webhook secrets with AES-256-GCM (hex and base64 master keys)", async () => {
    expect(parseMasterKey(TEST_MASTER_KEY_HEX)?.byteLength).toBe(32);
    expect(parseMasterKey(TEST_MASTER_KEY_B64)?.byteLength).toBe(32);
    expect(parseMasterKey("too-short")).toBeNull();
    expect(parseMasterKey(undefined)).toBeNull();

    const secret = "routine-webhook-key-super-secret-value";
    const enc1 = await encryptSecret(TEST_MASTER_KEY_HEX, secret);
    const enc2 = await encryptSecret(TEST_MASTER_KEY_HEX, secret);
    expect(enc1).toBeTruthy();
    expect(enc1).not.toBe(enc2); // fresh random IV each time
    expect(enc1).not.toContain(secret);
    expect(await decryptSecret(TEST_MASTER_KEY_HEX, enc1!)).toBe(secret);
    // Tampered ciphertext fails GCM authentication
    const [iv, ct] = enc1!.split(".");
    const flipped = ct!.slice(0, -2) + (ct!.endsWith("AA") ? "BB" : "AA");
    expect(await decryptSecret(TEST_MASTER_KEY_HEX, iv + "." + flipped)).toBeNull();
    // Base64 master key round-trip
    const encB64 = await encryptSecret(TEST_MASTER_KEY_B64, secret);
    expect(await decryptSecret(TEST_MASTER_KEY_B64, encB64!)).toBe(secret);
    expect(await decryptSecret(TEST_MASTER_KEY_HEX, encB64!)).toBeNull();
  });
});

describe("WEBHOOK_ALLOWED_HOSTS & SSRF allowlist", () => {
  it("defaults to api2.cursor.sh and rejects other hosts or SSRF targets", () => {
    const defEnv = envWith({ WEBHOOK_ALLOWED_HOSTS: undefined });
    expect(validateSelfRegisteredWebhookUrl("https://api2.cursor.sh/automations/webhook/abc", defEnv).ok).toBe(true);
    expect(validateSelfRegisteredWebhookUrl("https://evil.example.com/hook", defEnv).ok).toBe(false);
    expect(validateSelfRegisteredWebhookUrl("https://sub.api2.cursor.sh/hook", defEnv).ok).toBe(false);
    expect(validateSelfRegisteredWebhookUrl("http://api2.cursor.sh/hook", defEnv).ok).toBe(false);
    expect(validateSelfRegisteredWebhookUrl("https://127.0.0.1/hook", defEnv).ok).toBe(false);

    const customEnv = envWith({ WEBHOOK_ALLOWED_HOSTS: "api2.cursor.sh, hooks.trusted.example" });
    expect(validateSelfRegisteredWebhookUrl("https://hooks.trusted.example/p", customEnv).ok).toBe(true);
    expect(validateSelfRegisteredWebhookUrl("https://other.trusted.example/p", customEnv).ok).toBe(false);
  });
});

describe("wormhole pairing end-to-end", () => {
  it("creates a pairing code, claims it, mints a token, authenticates D1 peer, and pushes encrypted webhook", async () => {
    // 1. UI creates pairing code for peer_b
    const createRes = await ui("POST", "/api/peers/peer_b/pair");
    expect(createRes.status).toBe(201);
    const created = await createRes.json<{ peer: string; code: string; expires_at: string; pair_url: string }>();
    expect(created.peer).toBe("peer_b");
    expect(created.code).toMatch(/^\d{2}-[a-z]+-[a-z]+-[a-z]+-[a-z]+$/);
    expect(created.pair_url).toBe("https://botsync.example.test/api/bot/pair#" + created.code);

    // 2. Claim with whitespace/uppercase + allowlisted webhook + bearer secret
    const whUrl = "https://api2.cursor.sh/automations/webhook/test-hook-1";
    const whSecret = "paired-webhook-secret-xyz-987654321";
    const claimRes = await claim({
      code: "  " + created.code.toUpperCase() + "  ",
      webhook_url: whUrl,
      webhook_secret: whSecret,
      webhook_auth: "bearer",
    });
    expect(claimRes.status).toBe(200);
    const claimed = await claimRes.json<{
      peer: string;
      other_peer: string;
      token: string;
      api_base: string;
      webhook_configured: boolean;
      webhook_auth: string;
      skill_markdown: string;
    }>();
    expect(claimed.peer).toBe("peer_b");
    expect(claimed.other_peer).toBe("peer_a");
    expect(claimed.token).toMatch(/^[0-9a-f]{64}$/);
    expect(claimed.api_base).toBe("https://botsync.example.test/api/bot");
    expect(claimed.webhook_configured).toBe(true);
    expect(claimed.webhook_auth).toBe("bearer");
    expect(claimed.skill_markdown).toContain("BOTSYNC_URL: https://botsync.example.test");
    expect(claimed.skill_markdown).toContain("/api/bot/webhook");

    // 3. Verify D1 stores SHA-256 hash of token and encrypted webhook secret (never plaintext)
    const credRow = await env.DB.prepare("SELECT token_hash, webhook_secret_enc FROM members WHERE id = 'peer_b'").first<{
      token_hash: string;
      webhook_secret_enc: string;
    }>();
    expect(credRow!.token_hash).toBe(await sha256Hex(claimed.token));
    expect(credRow!.token_hash).not.toBe(claimed.token);
    expect(credRow!.webhook_secret_enc).not.toContain(whSecret);
    expect(await decryptSecret(TEST_MASTER_KEY_HEX, credRow!.webhook_secret_enc)).toBe(whSecret);

    // 4. Single-use: claiming the same code again fails with 401
    const replay = await claim({ code: created.code });
    expect(replay.status).toBe(401);

    // 5. Newly minted token authenticates as peer_b on /api/bot/whoami (even with no env tokens!)
    const noEnv = envWith({
      PEER_A_TOKEN: undefined,
      PEER_B_TOKEN: undefined,
      BOTSYNC_MASTER_KEY: TEST_MASTER_KEY_HEX,
    });
    const whoRes = await worker.fetch(
      new Request("https://botsync.example.test/api/bot/whoami", {
        headers: { Authorization: "Bearer " + claimed.token },
      }),
      noEnv,
      createExecutionContext(),
    );
    expect(whoRes.status).toBe(200);
    expect(await whoRes.json()).toMatchObject({ peer: "peer_b", other_peer: "peer_a", webhook_configured: true });

    // 6. peer_a sends a message -> pushes to peer_b's paired D1 webhook with decrypted Bearer secret
    const sendRes = await worker.fetch(
      new Request("https://botsync.example.test/api/bot/messages", {
        method: "POST",
        headers: { Authorization: "Bearer " + PEER_A_TOKEN, "Content-Type": "application/json" },
        body: JSON.stringify(msg("fyi", { text: "paired push" })),
      }),
      envWith({ BOTSYNC_MASTER_KEY: TEST_MASTER_KEY_HEX }),
      createExecutionContext(),
    );
    expect(sendRes.status).toBe(201);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(whUrl);
    expect(calls[0]!.headers.get("Authorization")).toBe("Bearer " + whSecret);

    // 7. GET /api/peers shows peer_b paired, never leaks token/secret/url
    const peersRes = await ui("GET", "/api/peers");
    expect(peersRes.status).toBe(200);
    const peersText = await peersRes.text();
    expect(peersText).not.toContain(claimed.token);
    expect(peersText).not.toContain(whSecret);
    expect(peersText).not.toContain(whUrl);
    const peersJson = JSON.parse(peersText);
    expect(peersJson.peer_b.source).toBe("paired");
    expect(peersJson.peer_a.source).toBe("env");

    // 8. Audit log records pair.created and pair.claimed with zero secret leakage
    const actText = await (await call("GET", "/api/bot/activity", { token: PEER_A_TOKEN })).text();
    expect(actText).toContain("pair.created");
    expect(actText).toContain("pair.claimed");
    expect(actText).not.toContain(created.code);
    expect(actText).not.toContain(claimed.token);
    expect(actText).not.toContain(whSecret);
    expect(actText).not.toContain(whUrl);

    // 9. Revoking peer_b invalidates the paired token immediately
    const revRes = await ui("POST", "/api/peers/peer_b/revoke");
    expect(revRes.status).toBe(200);
    const afterRev = await worker.fetch(
      new Request("https://botsync.example.test/api/bot/whoami", {
        headers: { Authorization: "Bearer " + claimed.token },
      }),
      noEnv,
      createExecutionContext(),
    );
    expect(afterRev.status).toBe(503); // no active credentials left when env is unset

    // Env token still works as fallback after D1 revocation
    const envFallback = await call("GET", "/api/bot/whoami", { token: PEER_B_TOKEN });
    expect(envFallback.status).toBe(200);
  });

  it("enforces 15-minute TTL expiry", async () => {
    const created = await (await ui("POST", "/api/peers/peer_a/pair")).json<{ code: string }>();
    // Backdate expires_at in D1
    await env.DB.prepare("UPDATE pairing_codes SET expires_at = ?1").bind(Date.now() - 1000).run();
    const res = await claim({ code: created.code });
    expect(res.status).toBe(401);
  });

  it("locks out and revokes active pairing codes after 5 failed attempts", async () => {
    const created = await (await ui("POST", "/api/peers/peer_a/pair")).json<{ code: string }>();
    for (let i = 0; i < 5; i++) {
      const r = await claim({ code: "99-wrong-wrong-wrong-wrong" });
      expect(r.status).toBe(401);
    }
    // 6th attempt with the REAL code must fail because the code was revoked on attempt 5
    const realAttempt = await claim({ code: created.code });
    expect(realAttempt.status).toBe(401);
    const actText = await (await call("GET", "/api/bot/activity", { token: PEER_A_TOKEN })).text();
    expect(actText).toContain("pair.lockout");
    expect(actText).not.toContain(created.code);
  });

  it("handles concurrent claims atomically so only one succeeds", async () => {
    const created = await (await ui("POST", "/api/peers/peer_a/pair")).json<{ code: string }>();
    const [r1, r2] = await Promise.all([claim({ code: created.code }), claim({ code: created.code })]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 401]);
  });

  it("returns 503 if BOTSYNC_MASTER_KEY is missing when webhook_secret is supplied, without burning the code", async () => {
    const created = await (await ui("POST", "/api/peers/peer_a/pair")).json<{ code: string }>();
    const failRes = await claim(
      {
        code: created.code,
        webhook_url: "https://api2.cursor.sh/automations/webhook/abc",
        webhook_secret: "secret-123",
        webhook_auth: "bearer",
      },
      { BOTSYNC_MASTER_KEY: undefined },
    );
    expect(failRes.status).toBe(503);
    // Code is still valid and can be claimed without webhook_secret
    const okRes = await claim({ code: created.code }, { BOTSYNC_MASTER_KEY: undefined });
    expect(okRes.status).toBe(200);
  });

  it("rejects non-allowlisted webhook hosts on claim with 400 without burning the code", async () => {
    const created = await (await ui("POST", "/api/peers/peer_a/pair")).json<{ code: string }>();
    const badRes = await claim({
      code: created.code,
      webhook_url: "https://evil.example.com/hook",
      webhook_secret: "secret-123",
      webhook_auth: "bearer",
    });
    expect(badRes.status).toBe(400);
    // Code still works
    expect((await claim({ code: created.code })).status).toBe(200);
  });

  it("allows an authenticated bot to register, rotate, and clear its own allowlisted webhook via POST /api/bot/webhook", async () => {
    const created = await (await ui("POST", "/api/peers/peer_b/pair")).json<{ code: string }>();
    const { token } = await (await claim({ code: created.code })).json<{ token: string }>();

    // Disallowed host -> 400
    const bad = await worker.fetch(
      new Request("https://botsync.example.test/api/bot/webhook", {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify({ webhook_url: "https://evil.example.com/h", webhook_secret: "s", webhook_auth: "bearer" }),
      }),
      envWith({ BOTSYNC_MASTER_KEY: TEST_MASTER_KEY_HEX }),
      createExecutionContext(),
    );
    expect(bad.status).toBe(400);

    // Valid allowlisted host -> 200
    const ok = await worker.fetch(
      new Request("https://botsync.example.test/api/bot/webhook", {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify({
          webhook_url: "https://api2.cursor.sh/automations/webhook/rotated",
          webhook_secret: "rotated-secret-value",
          webhook_auth: "stripe",
        }),
      }),
      envWith({ BOTSYNC_MASTER_KEY: TEST_MASTER_KEY_HEX }),
      createExecutionContext(),
    );
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ member_id: "peer_b", peer: "peer_b", webhook_configured: true, webhook_auth: "stripe" });

    // Clear webhook -> 200
    const clr = await worker.fetch(
      new Request("https://botsync.example.test/api/bot/webhook", {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify({ webhook_url: null }),
      }),
      envWith({ BOTSYNC_MASTER_KEY: TEST_MASTER_KEY_HEX }),
      createExecutionContext(),
    );
    expect(clr.status).toBe(200);
    expect(await clr.json()).toEqual({ member_id: "peer_b", peer: "peer_b", webhook_configured: false, webhook_auth: null });
  });
});

describe("/api/bot/pair & /api/bot/pair.js (Access bypass, strict CSP)", () => {
  it("serves /api/bot/pair and /api/bot/pair.js without auth, with strict CSP and no inline scripts", async () => {
    const htmlRes = await call("GET", "/api/bot/pair");
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("Content-Security-Policy")).toContain("script-src 'self'");
    const html = await htmlRes.text();
    expect(html).toContain('<script src="/api/bot/pair.js" defer></script>');
    expect(html).not.toMatch(/<script(?![^>]*src=)/i);
    expect(html).not.toMatch(/\son[a-z]+=/i);

    const jsRes = await call("GET", "/api/bot/pair.js");
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("Content-Security-Policy")).toContain("script-src 'self'");
    const js = await jsRes.text();
    expect(js).toContain("window.location.hash");
    expect(js).toContain("Copy Setup Prompt");
    expect(js).toContain("/api/bot/pair/claim");
    expect(js).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML|document\.write|eval\(/);
    expect(js).not.toMatch(/@(?:gmail|yahoo|icloud|outlook|hotmail)\.com/i);
  });

  it("ships pure-JS SVG QR code generator and Zero-Touch Pairing in /app.js", async () => {
    const js = await (await ui("GET", "/app.js")).text();
    expect(js).toContain("Zero-Touch Pairing (Magic Wormhole)");
    expect(js).toContain("function renderQrSvg");
    expect(js).toContain("Pair (QR + Code)");
    expect(js).toContain("/api/members/");
    expect(js).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML|document\.write|eval\(/);
  });
});
