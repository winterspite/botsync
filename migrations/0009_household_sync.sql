-- Household sync upgrades: planner ownership and trip nesting, meal planning, availability blocks,
-- a coverage/household request queue, and scheduled (deliver_at) messages.
-- Additive only: no existing table is rebuilt and no existing column changes.

-- 1. Planner owner (a member id, 'both' = everyone, 'tbd', or NULL = not set) and one-level trip nesting.
ALTER TABLE planners ADD COLUMN owner TEXT;
ALTER TABLE planners ADD COLUMN parent_id TEXT REFERENCES planners (id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_planners_parent ON planners (parent_id);

-- Carry over the older "Owner: ..." notes convention. Notes are left untouched.
UPDATE planners SET owner = 'both' WHERE owner IS NULL AND instr(lower(notes), 'owner: both') > 0;
UPDATE planners SET owner = 'tbd' WHERE owner IS NULL AND instr(lower(notes), 'owner: tbd') > 0;
UPDATE planners SET owner = (
  SELECT m.id FROM members m
  WHERE m.revoked_at IS NULL
    AND instr(replace(replace(replace(lower(planners.notes), char(10), ' '), '.', ' '), ',', ' ') || ' ', 'owner: ' || lower(m.display_name) || ' ') > 0
)
WHERE owner IS NULL
  AND 1 = (
    SELECT COUNT(*) FROM members m
    WHERE m.revoked_at IS NULL
      AND instr(replace(replace(replace(lower(planners.notes), char(10), ' '), '.', ' '), ',', ' ') || ' ', 'owner: ' || lower(m.display_name) || ' ') > 0
  );

-- 2. Food and meal planning.
CREATE TABLE IF NOT EXISTS meal_favourites (
  id           TEXT    PRIMARY KEY,
  space_id     TEXT    NOT NULL DEFAULT 'household',
  title        TEXT    NOT NULL,
  notes        TEXT,
  ingredients  TEXT    NOT NULL DEFAULT '[]',  -- JSON array of strings
  tags         TEXT    NOT NULL DEFAULT '[]',  -- JSON array of strings
  last_made_at TEXT,                           -- YYYY-MM-DD
  created_by   TEXT    NOT NULL,
  updated_by   TEXT    NOT NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_meal_favourites_space ON meal_favourites (space_id, title);

CREATE TABLE IF NOT EXISTS meal_requests (
  id           TEXT    PRIMARY KEY,
  space_id     TEXT    NOT NULL DEFAULT 'household',
  title        TEXT    NOT NULL,
  notes        TEXT,
  requested_by TEXT    NOT NULL,
  status       TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'scheduled', 'dismissed')),
  updated_by   TEXT    NOT NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_meal_requests_space ON meal_requests (space_id, status, created_at);

CREATE TABLE IF NOT EXISTS meal_plans (
  id           TEXT    PRIMARY KEY,
  space_id     TEXT    NOT NULL DEFAULT 'household',
  date         TEXT    NOT NULL,               -- YYYY-MM-DD
  slot         TEXT    NOT NULL DEFAULT 'dinner' CHECK (slot IN ('breakfast', 'lunch', 'dinner', 'snack')),
  title        TEXT    NOT NULL,
  notes        TEXT,
  ingredients  TEXT    NOT NULL DEFAULT '[]',  -- JSON array of strings
  favourite_id TEXT    REFERENCES meal_favourites (id) ON DELETE SET NULL,
  request_id   TEXT    REFERENCES meal_requests (id) ON DELETE SET NULL,
  assigned_to  TEXT,
  created_by   TEXT    NOT NULL,
  updated_by   TEXT    NOT NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_meal_plans_space_date ON meal_plans (space_id, date);
CREATE INDEX IF NOT EXISTS idx_meal_plans_favourite ON meal_plans (favourite_id, date);
CREATE INDEX IF NOT EXISTS idx_meal_plans_request ON meal_plans (request_id);

-- 3. Availability blocks.
CREATE TABLE IF NOT EXISTS availability_blocks (
  id         TEXT    PRIMARY KEY,
  space_id   TEXT    NOT NULL DEFAULT 'household',
  member_id  TEXT    NOT NULL,
  label      TEXT    NOT NULL,
  kind       TEXT    NOT NULL DEFAULT 'unavailable' CHECK (kind IN ('unavailable', 'in_office', 'away', 'busy')),
  starts_at  TEXT    NOT NULL,
  ends_at    TEXT    NOT NULL,
  notes      TEXT,
  created_by TEXT    NOT NULL,
  updated_by TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_availability_blocks_space ON availability_blocks (space_id, member_id);

-- 4. Coverage and household requests.
CREATE TABLE IF NOT EXISTS household_requests (
  id            TEXT    PRIMARY KEY,
  space_id      TEXT    NOT NULL DEFAULT 'household',
  from_member   TEXT,                          -- NULL when a human asked without picking a member
  to_member     TEXT,                          -- NULL = anyone
  kind          TEXT    NOT NULL DEFAULT 'general' CHECK (kind IN ('coverage', 'date_block', 'general')),
  title         TEXT    NOT NULL,
  notes         TEXT,
  starts_at     TEXT,
  ends_at       TEXT,
  status        TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'declined')),
  declined_by   TEXT    NOT NULL DEFAULT '[]', -- JSON array: members who passed on an "anyone" request
  responded_by  TEXT,
  responded_at  INTEGER,
  response_note TEXT,
  created_by    TEXT    NOT NULL,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_household_requests_space ON household_requests (space_id, status, created_at);

-- 5. Scheduled messages. deliver_at NULL = immediate. dispatched_at is set once, when a due message is pushed.
ALTER TABLE messages ADD COLUMN deliver_at INTEGER;
ALTER TABLE messages ADD COLUMN dispatched_at INTEGER;
CREATE INDEX IF NOT EXISTS idx_messages_due ON messages (deliver_at) WHERE deliver_at IS NOT NULL AND dispatched_at IS NULL;
