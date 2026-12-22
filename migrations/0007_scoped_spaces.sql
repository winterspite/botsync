-- Phase 3: Multiple scoped Spaces with per-space membership and view / use / edit roles.

CREATE TABLE IF NOT EXISTS spaces (
  id          TEXT    PRIMARY KEY,
  name        TEXT    NOT NULL,
  description TEXT,
  icon        TEXT,
  is_default  INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

INSERT OR IGNORE INTO spaces (id, name, description, icon, is_default, created_at, updated_at)
VALUES ('household', 'Household', 'Default shared space', '🏠', 1, CAST(strftime('%s','now') AS INTEGER) * 1000, CAST(strftime('%s','now') AS INTEGER) * 1000);

CREATE TABLE IF NOT EXISTS space_members (
  space_id   TEXT    NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  member_id  TEXT    NOT NULL,
  role       TEXT    NOT NULL CHECK (role IN ('view', 'use', 'edit')),
  added_at   INTEGER NOT NULL,
  PRIMARY KEY (space_id, member_id)
);
CREATE INDEX IF NOT EXISTS idx_space_members_member ON space_members (member_id);

-- Backfill existing resources into the default 'household' space.
ALTER TABLE lists ADD COLUMN space_id TEXT NOT NULL DEFAULT 'household';
ALTER TABLE planners ADD COLUMN space_id TEXT NOT NULL DEFAULT 'household';
ALTER TABLE trackers ADD COLUMN space_id TEXT NOT NULL DEFAULT 'household';

CREATE INDEX IF NOT EXISTS idx_lists_space ON lists (space_id, archived, updated_at);
CREATE INDEX IF NOT EXISTS idx_planners_space ON planners (space_id, starts_at);
CREATE INDEX IF NOT EXISTS idx_trackers_space ON trackers (space_id, updated_at);

-- Preserve full backwards-compatible access to 'household' for existing active members.
INSERT OR IGNORE INTO space_members (space_id, member_id, role, added_at)
SELECT 'household', id, 'edit', COALESCE(paired_at, created_at, CAST(strftime('%s','now') AS INTEGER) * 1000)
FROM members
WHERE revoked_at IS NULL;
