-- Generalize botsync from 2 fixed peers to N-member host-owned rooms with roles, scopes, and per-member message deliveries.

-- 1. Members table (replaces fixed 2-peer peer_credentials while preserving existing rows).
CREATE TABLE IF NOT EXISTS members (
  id                 TEXT    PRIMARY KEY,
  display_name       TEXT    NOT NULL,
  role               TEXT    NOT NULL CHECK (role IN ('owner', 'member', 'guest')),
  scopes_json        TEXT    NOT NULL,
  token_hash         TEXT,
  prev_token_hash    TEXT,
  webhook_url        TEXT,
  webhook_secret_enc TEXT,
  webhook_auth       TEXT    CHECK (webhook_auth IN ('hmac', 'stripe', 'bearer')),
  paired_at          INTEGER,
  paired_by          TEXT,
  revoked_at         INTEGER,
  created_at         INTEGER NOT NULL
);

INSERT OR IGNORE INTO members (
  id, display_name, role, scopes_json, token_hash, prev_token_hash,
  webhook_url, webhook_secret_enc, webhook_auth, paired_at, paired_by, revoked_at, created_at
)
SELECT
  peer,
  CASE peer WHEN 'peer_a' THEN 'Peer A' WHEN 'peer_b' THEN 'Peer B' ELSE peer END,
  'member',
  '["lists:read","lists:write","planners:read","planners:write","trackers:read","trackers:write","messages:send","messages:broadcast","events:propose"]',
  NULLIF(token_hash, ''),
  prev_token_hash,
  webhook_url,
  webhook_secret_enc,
  webhook_auth,
  paired_at,
  paired_by,
  revoked_at,
  paired_at
FROM peer_credentials;

-- 2. Per-member message delivery / inbox / ack tracking.
CREATE TABLE IF NOT EXISTS message_deliveries (
  message_id     TEXT    NOT NULL,
  recipient_id   TEXT    NOT NULL,
  status         TEXT    NOT NULL CHECK (status IN ('pending', 'pushed', 'acked')),
  delivery       TEXT    CHECK (delivery IS NULL OR delivery IN ('not_attempted', 'delivered', 'failed', 'inbox_only')),
  webhook_status INTEGER,
  pushed_at      INTEGER,
  acked_at       INTEGER,
  PRIMARY KEY (message_id, recipient_id)
);
CREATE INDEX IF NOT EXISTS idx_message_deliveries_inbox ON message_deliveries (recipient_id, status);
CREATE INDEX IF NOT EXISTS idx_message_deliveries_msg ON message_deliveries (message_id);

-- Backfill existing 2-peer messages into message_deliveries.
INSERT OR IGNORE INTO message_deliveries (
  message_id, recipient_id, status, delivery, webhook_status, pushed_at, acked_at
)
SELECT
  id, recipient, status, webhook_status, webhook_http_status, pushed_at, acked_at
FROM messages;

-- 3. Remove 2-peer CHECK constraints on messages.sender and messages.recipient so any member_id or 'all' works.
CREATE TABLE messages_new (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  id              TEXT    NOT NULL UNIQUE,
  sender          TEXT    NOT NULL,
  recipient       TEXT    NOT NULL,
  idempotency_key TEXT    NOT NULL,
  payload_hash    TEXT    NOT NULL,
  type            TEXT    NOT NULL CHECK (type IN ('propose_event', 'free_busy_response', 'list_update', 'plan_update', 'tracker_update', 'fyi')),
  payload         TEXT    NOT NULL,
  thread_id       TEXT    NOT NULL,
  hop_count       INTEGER NOT NULL DEFAULT 1,
  no_reply        INTEGER NOT NULL DEFAULT 0,
  requires_owner_confirmation INTEGER NOT NULL DEFAULT 0,
  applied_entity_type TEXT,
  applied_entity_id   TEXT,
  status          TEXT    NOT NULL CHECK (status IN ('pending', 'pushed', 'acked')),
  webhook_status  TEXT    NOT NULL DEFAULT 'not_attempted'
                  CHECK (webhook_status IN ('not_attempted', 'inbox_only', 'delivered', 'failed')),
  webhook_http_status INTEGER,
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL,
  pushed_at       INTEGER,
  acked_at        INTEGER,
  UNIQUE (sender, idempotency_key)
);

INSERT INTO messages_new (
  seq, id, sender, recipient, idempotency_key, payload_hash, type, payload, thread_id,
  hop_count, no_reply, requires_owner_confirmation, applied_entity_type, applied_entity_id,
  status, webhook_status, webhook_http_status, created_at, expires_at, pushed_at, acked_at
)
SELECT
  seq, id, sender, recipient, idempotency_key, payload_hash, type, payload, thread_id,
  hop_count, no_reply, requires_owner_confirmation, applied_entity_type, applied_entity_id,
  status, webhook_status, webhook_http_status, created_at, expires_at, pushed_at, acked_at
FROM messages;

DROP TABLE messages;
ALTER TABLE messages_new RENAME TO messages;

CREATE INDEX IF NOT EXISTS idx_messages_inbox ON messages (recipient, status, seq);
CREATE INDEX IF NOT EXISTS idx_messages_expires ON messages (expires_at);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages (thread_id, seq);
CREATE INDEX IF NOT EXISTS idx_messages_thread_sender ON messages (thread_id, sender);

-- 4. Generalize pairing_codes to support arbitrary member_id, display_name, role, and scopes_json.
CREATE TABLE pairing_codes_new (
  id              TEXT    PRIMARY KEY,
  member_id       TEXT    NOT NULL,
  display_name    TEXT    NOT NULL,
  role            TEXT    NOT NULL CHECK (role IN ('owner', 'member', 'guest')),
  scopes_json     TEXT    NOT NULL,
  code_hash       TEXT    NOT NULL,
  created_by      TEXT    NOT NULL,
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  used_at         INTEGER,
  revoked_at      INTEGER
);

INSERT INTO pairing_codes_new (
  id, member_id, display_name, role, scopes_json,
  code_hash, created_by, created_at, expires_at, failed_attempts, used_at, revoked_at
)
SELECT
  id,
  peer,
  CASE peer WHEN 'peer_a' THEN 'Peer A' WHEN 'peer_b' THEN 'Peer B' ELSE peer END,
  'member',
  '["lists:read","lists:write","planners:read","planners:write","trackers:read","trackers:write","messages:send","messages:broadcast","events:propose"]',
  code_hash, created_by, created_at, expires_at, failed_attempts, used_at, revoked_at
FROM pairing_codes;

DROP TABLE pairing_codes;
ALTER TABLE pairing_codes_new RENAME TO pairing_codes;

CREATE INDEX IF NOT EXISTS idx_pairing_codes_member_active ON pairing_codes (member_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_pairing_codes_hash ON pairing_codes (code_hash);
