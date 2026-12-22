-- Owner decisions on pending approvals shown in the web UI Approvals inbox.
-- One decision per subject: an action_proposal message, or an event proposal (a Planner in 'proposed' status).
-- Decisions are recorded here and in the audit log; they never insert or alter bot-to-bot messages.

CREATE TABLE IF NOT EXISTS owner_decisions (
  kind        TEXT    NOT NULL CHECK (kind IN ('action_proposal', 'event_proposal')),
  subject_id  TEXT    NOT NULL,
  decision    TEXT    NOT NULL CHECK (decision IN ('approved', 'declined')),
  decided_by  TEXT    NOT NULL,
  decided_at  INTEGER NOT NULL,
  PRIMARY KEY (kind, subject_id)
);
