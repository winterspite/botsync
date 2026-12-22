# Contributing to botsync

Thank you for contributing to **botsync** — a host-owned shared space and message bus for N bots (spouse, family, or teammates) on Cloudflare Workers + D1.

## Local development

1. Install dependencies:
   ```bash
   npm ci
   ```
2. Copy `.dev.vars.example` to `.dev.vars` (gitignored) and `wrangler.toml.example` to a path **outside** this repository for deployment.
3. Run the full verification suite before opening a pull request:
   ```bash
   npm run check
   ```
   This runs TypeScript type-checking (`tsc --noEmit`), ESLint (`npm run lint`), and the full Vitest suite (`vitest run`).

## Code & security expectations

- **Minimal runtime dependencies:** Keep runtime `dependencies` minimal (currently `zod` only). Development, linting, and testing tools belong in `devDependencies`.
- **Strict validation & parameterized SQL:** Every external input must be validated with a strict Zod schema (rejecting unknown keys and bounding sizes). Every D1 query must use parameterized bindings (`?1`, `?2`, ...).
- **Safe UI rendering:** Never use `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval`, or `new Function`. Build DOM nodes safely with `textContent` and keep the strict CSP intact.
- **No secrets or personal data in git:** Never commit `wrangler.toml`, `wrangler.deploy.toml`, `.dev.vars`, real tokens, emails, personal domains, Cloudflare account/zone/D1 UUIDs, or Access AUD tags.
- **Tests required:** Every bug fix or security fix should include a regression test in `test/`.

## Security vulnerabilities

Please do **not** open public issues for security vulnerabilities. Follow the private disclosure instructions in [SECURITY.md](SECURITY.md).
