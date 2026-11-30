-- Visitor counter for the admin panel: one row per (day, visitor). The visitor id is a keyed hash of IP + browser
-- (the raw IP is never stored). Rows older than 90 days are deleted by the cron. Safe to run repeatedly.
CREATE TABLE IF NOT EXISTS visits (
  day TEXT NOT NULL,          -- UTC date, YYYY-MM-DD
  vid TEXT NOT NULL,          -- keyed hash of ip + user agent
  country TEXT,
  n INTEGER NOT NULL DEFAULT 1,   -- page loads that day
  first INTEGER NOT NULL,     -- unix seconds
  last INTEGER NOT NULL,
  PRIMARY KEY (day, vid)
);
CREATE INDEX IF NOT EXISTS idx_visits_last ON visits(last);
