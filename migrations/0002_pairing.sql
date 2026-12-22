-- Magic Wormhole-style QR + 4-word pairing codes and D1-backed peer credentials.

CREATE TABLE IF NOT EXISTS pairing_codes (
  id              TEXT    PRIMARY KEY,
  peer            TEXT    NOT NULL CHECK (peer IN ('peer_a', 'peer_b')),
  code_hash       TEXT    NOT NULL,
  created_by      TEXT    NOT NULL,
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  used_at         INTEGER,
  revoked_at      INTEGER
);
CREATE INDEX IF NOT EXISTS idx_pairing_codes_peer_active ON pairing_codes (peer, expires_at);
CREATE INDEX IF NOT EXISTS idx_pairing_codes_hash ON pairing_codes (code_hash);

CREATE TABLE IF NOT EXISTS peer_credentials (
  peer               TEXT    PRIMARY KEY CHECK (peer IN ('peer_a', 'peer_b')),
  token_hash         TEXT    NOT NULL,
  prev_token_hash    TEXT,
  webhook_url        TEXT,
  webhook_secret_enc TEXT,
  webhook_auth       TEXT    CHECK (webhook_auth IN ('hmac', 'stripe', 'bearer')),
  paired_at          INTEGER NOT NULL,
  paired_by          TEXT    NOT NULL,
  revoked_at         INTEGER
);
