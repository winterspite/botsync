-- Add generic read-only query and confirm-first action message types.
-- SQLite cannot alter a CHECK constraint in place, so rebuild the messages table with the widened type list.

CREATE TABLE messages_new (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  id              TEXT    NOT NULL UNIQUE,
  sender          TEXT    NOT NULL,
  recipient       TEXT    NOT NULL,
  idempotency_key TEXT    NOT NULL,
  payload_hash    TEXT    NOT NULL,
  type            TEXT    NOT NULL CHECK (type IN ('propose_event', 'free_busy_response', 'list_update', 'plan_update', 'tracker_update', 'fyi', 'query_request', 'query_response', 'action_proposal', 'action_result')),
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
