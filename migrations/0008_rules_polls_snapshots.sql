-- Phase 4: Per-member sharing rules, space-scoped date/option polls, and hardened read-only snapshot share links.

CREATE TABLE IF NOT EXISTS sharing_rules (
  member_id                    TEXT    PRIMARY KEY,
  calendar_visibility          TEXT    NOT NULL DEFAULT 'free_busy' CHECK (calendar_visibility IN ('none', 'free_busy', 'full')),
  require_confirm_before_share INTEGER NOT NULL DEFAULT 1 CHECK (require_confirm_before_share IN (0, 1)),
  allowed_topics               TEXT,
  notes                        TEXT,
  updated_by                   TEXT    NOT NULL,
  updated_at                   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS polls (
  id                TEXT    PRIMARY KEY,
  space_id          TEXT    NOT NULL DEFAULT 'household',
  title             TEXT    NOT NULL,
  description       TEXT,
  kind              TEXT    NOT NULL CHECK (kind IN ('date', 'option')),
  status            TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  multi_select      INTEGER NOT NULL DEFAULT 0 CHECK (multi_select IN (0, 1)),
  created_by_type   TEXT    NOT NULL CHECK (created_by_type IN ('human', 'bot', 'system')),
  created_by_id     TEXT    NOT NULL,
  created_by_name   TEXT    NOT NULL,
  closed_at         INTEGER,
  winning_option_id TEXT,
  planner_id        TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_polls_space ON polls (space_id, status, updated_at);

CREATE TABLE IF NOT EXISTS poll_options (
  id        TEXT    PRIMARY KEY,
  poll_id   TEXT    NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
  label     TEXT    NOT NULL,
  starts_at TEXT,
  ends_at   TEXT,
  position  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_poll_options_poll ON poll_options (poll_id, position);

CREATE TABLE IF NOT EXISTS poll_votes (
  poll_id    TEXT    NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
  option_id  TEXT    NOT NULL REFERENCES poll_options(id) ON DELETE CASCADE,
  voter_type TEXT    NOT NULL CHECK (voter_type IN ('human', 'bot', 'system')),
  voter_id   TEXT    NOT NULL,
  voter_name TEXT    NOT NULL,
  voted_at   INTEGER NOT NULL,
  PRIMARY KEY (poll_id, option_id, voter_id)
);
CREATE INDEX IF NOT EXISTS idx_poll_votes_poll ON poll_votes (poll_id);

CREATE TABLE IF NOT EXISTS space_snapshots (
  id               TEXT    PRIMARY KEY,
  space_id         TEXT    NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  label            TEXT    NOT NULL,
  token_hash       TEXT    NOT NULL UNIQUE,
  include_lists    INTEGER NOT NULL DEFAULT 1 CHECK (include_lists IN (0, 1)),
  include_planners INTEGER NOT NULL DEFAULT 1 CHECK (include_planners IN (0, 1)),
  include_trackers INTEGER NOT NULL DEFAULT 0 CHECK (include_trackers IN (0, 1)),
  snapshot_json    TEXT    NOT NULL,
  created_by       TEXT    NOT NULL,
  created_at       INTEGER NOT NULL,
  synced_at        INTEGER NOT NULL,
  expires_at       INTEGER,
  revoked_at       INTEGER
);
CREATE INDEX IF NOT EXISTS idx_space_snapshots_space ON space_snapshots (space_id, created_at);
