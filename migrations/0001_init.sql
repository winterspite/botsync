-- botsync initial schema

-- Messages exchanged between the two peers (inbox fallback for webhook push).
CREATE TABLE IF NOT EXISTS messages (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  id              TEXT    NOT NULL UNIQUE,
  sender          TEXT    NOT NULL CHECK (sender IN ('peer_a', 'peer_b')),
  recipient       TEXT    NOT NULL CHECK (recipient IN ('peer_a', 'peer_b')),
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
CREATE INDEX IF NOT EXISTS idx_messages_inbox ON messages (recipient, status, seq);
CREATE INDEX IF NOT EXISTS idx_messages_expires ON messages (expires_at);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages (thread_id, seq);

-- Thread lifecycle for structured flows (propose_event -> free_busy_response -> ...).
CREATE TABLE IF NOT EXISTS threads (
  id          TEXT    PRIMARY KEY,
  status      TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  hops        INTEGER NOT NULL DEFAULT 0,   -- highest hop_count seen in the thread
  no_reply    INTEGER NOT NULL DEFAULT 0,   -- last message asked for no reply
  created_by  TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,             -- latest expiry among the thread's messages
  resolved_by TEXT,
  resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_threads_updated ON threads (updated_at);

-- Shared lists.
CREATE TABLE IF NOT EXISTS lists (
  id          TEXT    PRIMARY KEY,
  name        TEXT    NOT NULL,
  archived    INTEGER NOT NULL DEFAULT 0,
  version     INTEGER NOT NULL DEFAULT 1,
  created_by  TEXT    NOT NULL,
  updated_by  TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS list_items (
  id          TEXT    PRIMARY KEY,
  list_id     TEXT    NOT NULL REFERENCES lists (id) ON DELETE CASCADE,
  text        TEXT    NOT NULL,
  checked     INTEGER NOT NULL DEFAULT 0,
  position    INTEGER NOT NULL DEFAULT 0,
  created_by  TEXT    NOT NULL,
  updated_by  TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_list_items_list ON list_items (list_id, position);

-- Shared planners (proposed / confirmed events and plans).
CREATE TABLE IF NOT EXISTS planners (
  id          TEXT    PRIMARY KEY,
  title       TEXT    NOT NULL,
  notes       TEXT,
  starts_at   TEXT,
  ends_at     TEXT,
  location    TEXT,
  status      TEXT    NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'confirmed', 'cancelled')),
  version     INTEGER NOT NULL DEFAULT 1,
  created_by  TEXT    NOT NULL,
  updated_by  TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_planners_starts ON planners (starts_at);

-- Shared trackers and their entries.
CREATE TABLE IF NOT EXISTS trackers (
  id          TEXT    PRIMARY KEY,
  name        TEXT    NOT NULL,
  unit        TEXT,
  target      REAL,
  version     INTEGER NOT NULL DEFAULT 1,
  created_by  TEXT    NOT NULL,
  updated_by  TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tracker_entries (
  id          TEXT    PRIMARY KEY,
  tracker_id  TEXT    NOT NULL REFERENCES trackers (id) ON DELETE CASCADE,
  value       REAL    NOT NULL,
  note        TEXT,
  recorded_by TEXT    NOT NULL,
  recorded_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tracker_entries_tracker ON tracker_entries (tracker_id, recorded_at);

-- Audit log shown in the Bot Activity tab.
CREATE TABLE IF NOT EXISTS bot_activity (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  id           TEXT    NOT NULL UNIQUE,
  actor        TEXT    NOT NULL,
  actor_kind   TEXT    NOT NULL CHECK (actor_kind IN ('bot', 'human', 'system')),
  action       TEXT    NOT NULL,
  entity_type  TEXT,
  entity_id    TEXT,
  summary      TEXT    NOT NULL,
  details      TEXT,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bot_activity_created ON bot_activity (created_at);

-- Fixed-window rate limiting per actor.
CREATE TABLE IF NOT EXISTS rate_limits (
  actor        TEXT    NOT NULL,
  window_start INTEGER NOT NULL,
  count        INTEGER NOT NULL,
  PRIMARY KEY (actor, window_start)
);
