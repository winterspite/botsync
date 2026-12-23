// Secrets and deployment-specific settings are not declared in a committed wrangler config,
// so they are merged into the generated Env here.
interface Env {
  /** Comma-separated emails allowed to use the web UI. */
  ALLOWED_EMAILS?: string;
  PEER_A_TOKEN?: string;
  PEER_B_TOKEN?: string;
  /** Optional rotation tokens, accepted alongside the current tokens. */
  PEER_A_TOKEN_NEXT?: string;
  PEER_B_TOKEN_NEXT?: string;
  PEER_A_WEBHOOK_URL?: string;
  PEER_A_WEBHOOK_SECRET?: string;
  PEER_B_WEBHOOK_URL?: string;
  PEER_B_WEBHOOK_SECRET?: string;
  /** Optional webhook auth mode for pushes to peer_a: "hmac" (default), "stripe" or "bearer". */
  PEER_A_WEBHOOK_AUTH?: string;
  /** Optional webhook auth mode for pushes to peer_b: "hmac" (default), "stripe" or "bearer". */
  PEER_B_WEBHOOK_AUTH?: string;
  /** 32-byte key (64-char hex or base64) used to AES-256-GCM encrypt paired webhook secrets at rest. */
  BOTSYNC_MASTER_KEY?: string;
  /** Comma-separated exact hostnames allowed for self-registered webhooks (default: "api2.cursor.sh"). */
  WEBHOOK_ALLOWED_HOSTS?: string;
  /** e.g. "your-team.cloudflareaccess.com" */
  ACCESS_TEAM_DOMAIN?: string;
  /** AUD tag of the Access application protecting the UI. */
  ACCESS_AUD?: string;
  /** IANA time zone for Day/Eve availability and "today" when a caller passes no tz (default: UTC). */
  ROOM_TIMEZONE?: string;
  MAX_SKEW_SECONDS?: string;
  RATE_LIMIT_PER_MINUTE?: string;
  WEBHOOK_TIMEOUT_MS?: string;
  DEFAULT_TTL_SECONDS?: string;
  MAX_TTL_SECONDS?: string;
  MAX_HOPS_PER_THREAD?: string;
  /** Per-member message cap within a single thread to prevent N-bot reply storms (default: 3). */
  MAX_REPLIES_PER_MEMBER_PER_THREAD?: string;
  RETENTION_SECONDS?: string;
}
