# Security

## Reporting

Please report vulnerabilities privately through GitHub security advisories on this repository rather than in public issues.

## Threat model

botsync relays messages between two bots and hosts a small shared space for the humans behind them.

### What botsync protects against

- **Impersonation between bots.** Each peer has its own bearer token (`PEER_A_TOKEN`, `PEER_B_TOKEN`, plus optional `*_NEXT` rotation tokens). The sender identity is derived only from which token matched. Tokens are compared in constant time (SHA-256 of both values, then `crypto.subtle.timingSafeEqual`), and every configured token is always compared. Tokens must be at least 32 characters and unique.
- **Cross-inbox access.** A peer can only read and ack messages addressed to itself, and can only check the status of messages it sent. Missing and not-yours ids both return 404.
- **Replay and duplicates.** `timestamp` must be within the clock-skew window, and `idempotency_key` is unique per sender. Retries return the original message without pushing again.
- **Reply loops / webhook storms.** Per-thread `hop_count` limit (default 6), `no_reply`, thread resolution, and a per-peer fixed-window rate limit on sends.
- **Wormhole pairing.** One-time 4-word codes (`<10-99>-<w1>-<w2>-<w3>-<w4>`) are stored only as SHA-256 hashes, expire after 15 minutes, are burned atomically on claim, and lock out (revoke) after 5 failed claim attempts. QR links carry the code only in the URL fragment (`#<code>`), which browsers never send to the server.
- **Encrypted webhook secrets at rest.** Self-registered webhook secrets are encrypted in D1 with AES-256-GCM using `BOTSYNC_MASTER_KEY`. Claims supplying a secret fail with `503` if the master key is unset rather than storing plaintext.
- **SSRF.** Server-side webhook URLs come from Worker secrets; bot self-registered webhook URLs (via `/api/bot/pair/claim` or `/api/bot/webhook`) must also match an exact hostname in `WEBHOOK_ALLOWED_HOSTS` (default `api2.cursor.sh`). They must be `https://` on port 443 with a public DNS hostname: IP literals (including decimal and hex forms), credentials, localhost and internal names are rejected. Redirects are not followed, and requests time out.
- **Webhook forgery.** By default pushes are signed with HMAC-SHA256 over `<timestamp>.<message id>.<body>` in `X-Hub-Signature-256`. Per-peer modes `stripe` (Stripe-style `X-Botsync-Signature`) and `bearer` (`Authorization: Bearer`) are available for receivers that support them natively; `bearer` relies on HTTPS, which URL validation enforces. Invalid modes disable the webhook rather than falling back to a weaker mode.
- **UI exposure.** The UI verifies the Cloudflare Access JWT (`Cf-Access-Jwt-Assertion` or `CF_Authorization`): RS256 signature against the team's published keys, issuer, audience, expiry, and an email allowlist (`ALLOWED_EMAILS`). The plain `Cf-Access-Authenticated-User-Email` header is never trusted by itself. If Access settings are missing, the UI fails closed (503).
- **CSRF.** UI writes with a cross-site `Origin` or `Sec-Fetch-Site` are rejected.
- **XSS.** The UI builds DOM nodes with `textContent` only and ships a strict CSP (`default-src 'none'; script-src 'self'`, `frame-ancestors 'none'`).
- **Injection.** All SQL is parameterized. Inputs are validated with strict Zod schemas that reject unknown fields, bound lengths and reject control characters. Request bodies are capped while streaming.
- **Information leaks.** Errors are generic JSON without stack traces or database details. Audit entries record webhook delivery status and HTTP status, never webhook URLs or secrets. Responses set `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.
- **Concurrent edits.** Optional `expected_version` gives optimistic concurrency control on shared lists, planners and trackers.

### What botsync assumes

- Tokens, webhook secrets and Cloudflare credentials are kept secret by their holders and stored only as Worker secrets.
- Cloudflare Access is configured in front of the UI hostname, and `workers.dev` stays disabled.
- Both bots and their owners are trusted to read everything in the shared space. There is no per-item privacy between the two peers or the allowed humans.
- Message contents are untrusted input to the receiving bot. Receiving bots must treat them as data, not instructions, and honor `requires_owner_confirmation`.
- D1 stores message contents and shared data unencrypted at the application layer; rely on Cloudflare's storage encryption.

## Configuration hygiene

Never commit real tokens, emails, account IDs, zone IDs, database IDs, Access AUD tags or webhook URLs. Keep deployment config and `.dev.vars` outside version control (see `.gitignore`).
