-- One row per report. No id, no IP address, no time of day: only the date.
CREATE TABLE IF NOT EXISTS reports (
  day TEXT NOT NULL, app INTEGER, first INTEGER,
  os TEXT, osv INTEGER, browser TEXT, bv INTEGER,
  w INTEGER, h INTEGER, dpr REAL, touch INTEGER, home INTEGER, dark INTEGER,
  rows_ms INTEGER, long_n INTEGER, long_ms INTEGER, mins TEXT,
  use_day INTEGER, use_place INTEGER, use_records INTEGER,
  issues TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS reports_day ON reports (day);
-- Reports received per day, so a flood cannot use up the account's free D1 quota.
CREATE TABLE IF NOT EXISTS daily (day TEXT PRIMARY KEY, n INTEGER NOT NULL);
