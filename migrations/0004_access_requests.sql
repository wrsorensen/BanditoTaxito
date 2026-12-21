-- v1.9.0: Request access + invite tracking (same flow as PV Dogleg).
-- invited_at: when the admin last opened an invite email for this user.
-- "Signed in" = last_seen_at is set (first API call after sign-in).
ALTER TABLE users ADD COLUMN invited_at TEXT;

-- One row per email that signed in but was not on the list.
-- status: pending | approved | denied
CREATE TABLE IF NOT EXISTS requests (
  email TEXT PRIMARY KEY,
  first TEXT NOT NULL,
  last TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT,
  notified_at TEXT
);
