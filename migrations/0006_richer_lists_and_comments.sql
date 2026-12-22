-- Richer List items (category, notes, quantity, assignee, due_date, url) and item/planner comments.

ALTER TABLE list_items ADD COLUMN category TEXT;
ALTER TABLE list_items ADD COLUMN notes TEXT;
ALTER TABLE list_items ADD COLUMN quantity TEXT;
ALTER TABLE list_items ADD COLUMN assignee TEXT;
ALTER TABLE list_items ADD COLUMN due_date TEXT;
ALTER TABLE list_items ADD COLUMN url TEXT;

CREATE INDEX IF NOT EXISTS idx_list_items_category ON list_items (list_id, category);

CREATE TABLE IF NOT EXISTS item_comments (
  id          TEXT    PRIMARY KEY,
  entity_type TEXT    NOT NULL CHECK (entity_type IN ('list_item', 'planner')),
  entity_id   TEXT    NOT NULL,
  author_type TEXT    NOT NULL CHECK (author_type IN ('bot', 'human', 'system')),
  author_id   TEXT    NOT NULL,
  author_name TEXT    NOT NULL,
  body        TEXT    NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_item_comments_entity ON item_comments (entity_type, entity_id, created_at);
