-- v1.11.0: usage stats for the admin screen (same idea as PV Dogleg).
-- One row per user per local day; opens = times the app was loaded that day.
CREATE TABLE IF NOT EXISTS app_opens (
  user_id INTEGER NOT NULL,
  day TEXT NOT NULL,
  opens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);
